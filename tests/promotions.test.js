const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { eligible, shuffle } = require("../src/promotion");

const item = {
  id: "club-1", title: "신입 모집", category: "동아리", url: "https://example.org/",
  image: "club.png", start: "2030-01-01", end: "2030-01-02",
};
const first = Date.parse("2029-12-31T15:00:00Z");

test("each popup can show any permutation exactly once per cycle", () => {
  const orders = new Set();
  for (let a = 0; a < 3; a++) {
    for (let b = 0; b < 2; b++) {
      const values = [a / 3, b / 2];
      const order = shuffle(["a", "b", "c"], () => values.shift());
      orders.add(order.join(""));
      assert.deepEqual(order.sort(), ["a", "b", "c"]);
    }
  }
  assert.equal(orders.size, 6);
  assert.deepEqual(shuffle([]), []);
  assert.deepEqual(shuffle(["a"]), ["a"]);
});

test("banner uses inclusive KST dates and respects dismissal", () => {
  assert.equal(eligible(item, first - 1, []), false);
  assert.equal(eligible(item, first, []), true);
  assert.equal(eligible(item, first + 172800000 - 1, []), true);
  assert.equal(eligible(item, first + 172800000, []), false);
  assert.equal(eligible(item, first, [item.id]), false);
});

test("invalid entries cannot turn into promotions or cross-origin image requests", () => {
  for (const invalid of [
    { image: "../x.jpg" }, { image: "https://example.org/a.png" }, { image: "a.svg" },
    { image: "a.jpg?x" }, { url: "javascript:alert(1)" }, { url: "https://a:b@example.org" },
    { url: "http://example.org" }, { category: "unknown" }, { end: "2030-02-30" }, { id: "" },
  ]) assert.equal(eligible({ ...item, ...invalid }, first, []), false);
});

test("published data contains only reviewed display fields and local assets", () => {
  const entries = require("../landing/assets/promotions.json");
  assert.ok(Array.isArray(entries));
  const ids = new Set();
  for (const entry of entries) {
    assert.deepEqual(Object.keys(entry).sort(), Object.keys(item).sort());
    assert.equal(eligible(entry, Date.parse(entry.start), []), true);
    assert.ok(!ids.has(entry.id));
    ids.add(entry.id);
    const image = fs.statSync(path.join(__dirname, "../landing/assets/promotions", entry.image));
    assert.ok(image.isFile() && image.size > 0 && image.size <= 2 * 1024 * 1024);
  }
});

const origin = "https://linkhu.nageunelab.com";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAABCAYAAAD5PA/NAAAADElEQVR4AWJiQAMAAAAA//+ooHklAAAABklEQVQDAAAzAAMJRmEdAAAAAElFTkSuQmCC";

function application(changes = {}) {
  const data = new FormData();
  const values = {
    title: item.title, category: item.category, url: item.url, description: "소개",
    start: today(), end: today(9), email: "a@example.org",
    image: new Blob([Buffer.from(png, "base64")], { type: "image/png" }),
    consent: "yes", transfer: "yes", ...changes,
  };
  for (const [key, value] of Object.entries(values)) data.append(key, value);
  return data;
}

async function send(body, env, method = "POST", source = origin) {
  const { default: worker } = await import("../workers/promotions.mjs");
  const request = new Request("https://example.org/applications", {
    method, headers: { Origin: source }, body,
  });
  return worker.fetch(request, env);
}

const allow = { limit: async () => ({ success: true }) };

const day = 86400000;
const today = (offset = 0) => new Date(Date.now() + 9 * 3600000 + offset * day).toISOString().slice(0, 10);

test("no public read, other origins, bad files, bad fields or excessive requests", async () => {
  const env = { RATE_LIMITER: allow, PROMOTIONS_ENABLED: "true" };
  assert.equal((await send(null, env, "OPTIONS")).status, 204);
  assert.equal((await send(null, env, "GET")).status, 405);
  const denied = await send(application(), env, "POST", origin + ".example.org");
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("Access-Control-Allow-Origin"), null);
  for (const change of [
    { end: today(30) }, { start: today(-1) }, { email: "a@a.org,b@a.org" },
    { url: "https://a:b@example.org" }, { url: "https://a.org/ a" },
    { start: "2099-02-29" }, { end: "2010-01-01" }, { email: "no" }, { consent: "" },
    { url: "http://example.org" }, { transfer: "no" }, { extra: "1" }, { title: "a".repeat(17) },
  ]) assert.equal((await send(application(change), env)).status, 400);
  const duplicate = application();
  duplicate.append("email", "b@example.org");
  assert.equal((await send(duplicate, env)).status, 400);
  const fake = new Blob(["not image"], { type: "image/png" });
  assert.equal((await send(application({ image: fake }), env)).status, 415);
  const large = new Blob([new Uint8Array(2200000)], { type: "image/jpeg" });
  assert.equal((await send(application({ image: large }), env)).status, 413);
  assert.equal((await send(application(), {
    RATE_LIMITER: { limit: async () => ({ success: false }) },
  })).status, 429);
});

test("carousel skips broken images and never follows a swipe as a link click", async () => {
  const slides = ["broken", "first", "second"].map((id) => ({
    ...item, id, title: id, image: id + ".png", url: "https://example.org/" + id,
    start: "2000-01-01", end: "2099-12-31",
  }));
  const el = () => Object.assign(new EventTarget(), { hidden: true });
  const box = Object.assign(el(), { matches: () => false });
  const link = Object.assign(el(), {
    replaceChildren(img) { this.firstElementChild = img; },
    setPointerCapture() {},
  });
  const elements = {
    promotion: box, "promotion-link": link, "promotion-dismiss": el(), "promotion-toggle": el(),
  };
  const requests = [];
  const context = {
    module: {}, URL, AbortSignal,
    chrome: { storage: { local: { get: async () => ({}) } } },
    document: Object.assign(el(), { getElementById: (id) => elements[id] }),
    matchMedia: () => Object.assign(el(), { matches: true }),
    Math: Object.assign(Object.create(Math), { random: () => 0.99 }),
    Image: class { naturalWidth = 4; naturalHeight = 1; async decode() {} },
    clearTimeout() {}, setTimeout() {},
    async fetch(url) {
      requests.push(url);
      if (url.endsWith("/promotions")) throw new Error("worker unavailable");
      if (url.endsWith(".json")) return Response.json(slides);
      return { ok: !url.endsWith("broken.png"), blob: () => new Blob(["img"], { type: "image/png" }) };
    },
  };
  require("node:vm").runInNewContext(fs.readFileSync(require.resolve("../src/promotion"), "utf8"), context);
  await context.module.exports.show();
  assert.equal(box.hidden, false);
  assert.equal(link.href, slides[1].url);
  assert.equal(link.firstElementChild.alt, "first");
  assert.equal(requests.length, 4);
  function fire(name, fields) {
    return link.dispatchEvent(Object.assign(new Event(name, { cancelable: true }), fields));
  }
  const pointer = { isPrimary: true, button: 0, pointerId: 1, clientY: 15 };
  fire("pointerdown", { ...pointer, clientX: 110 });
  fire("pointerup", { ...pointer, clientX: 40 });
  assert.equal(fire("click", { detail: 1 }), false);
  await new Promise(setImmediate);
  assert.equal(link.href, slides[2].url);
  assert.equal(link.firstElementChild.alt, "second");
  assert.equal(fire("click", { detail: 1 }), true);
  fire("keydown", { key: "ArrowLeft" });
  await new Promise(setImmediate);
  assert.equal(link.href, slides[1].url);
  assert.equal(requests.filter((url) => url.endsWith("broken.png")).length, 1);
});

test("promotion applications only submit after explicit activation", async () => {
  const dir = path.join(__dirname, "../landing/promote");
  const html = fs.readFileSync(path.join(dir, "index.html"), "utf8");
  assert.match(html, /form-action 'none'/);
  assert.match(html, /<fieldset disabled>/);
  assert.match(html, /<button type="submit" disabled>/);
  const source = fs.readFileSync(path.join(dir, "promote.js"), "utf8");
  for (const open of [undefined, "false", "true"]) {
    const field = { value: "", setCustomValidity() {}, addEventListener() {} };
    const parts = { fieldset: { disabled: true }, button: { disabled: true }, ".picture img": {} };
    const elements = { image: field, title: field, url: field, description: field, start: {}, end: {} };
    const listeners = {};
    const form = {
      dataset: { open }, elements,
      querySelector: (key) => parts[key],
      addEventListener: (key, fn) => { listeners[key] = fn; },
      reportValidity: () => true,
    };
    let calls = 0;
    require("node:vm").runInNewContext(source, {
      document: { querySelector: () => form, getElementById: () => ({ focus() {} }) },
      FormData: class {}, URL, AbortSignal,
      fetch: async () => { calls++; return { status: 429 }; },
    });
    assert.equal(parts.fieldset.disabled, false);
    assert.equal(parts.button.disabled, open !== "true");
    let prevented = false;
    await listeners.submit({ preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(calls, open === "true" ? 1 : 0);
  }
});

async function fixture(t) {
  const { DatabaseSync } = require("node:sqlite");
  const { timingSafeEqual, randomBytes } = require("node:crypto");
  const { default: worker } = await import("../workers/promotions.mjs");
  const db = new DatabaseSync(":memory:");
  db.exec(fs.readFileSync(path.join(__dirname, "../workers/promotions.sql"), "utf8"));
  const originals = new Map();
  const mail = [];
  const env = {
    DB: {
      prepare(sql) {
        const query = db.prepare(sql);
        return {
          bind: (...values) => ({
            first: async () => query.get(...values),
            all: async () => ({ results: query.all(...values) }),
            run: async () => query.run(...values),
          }),
        };
      },
    },
    APPLICATIONS: {
      get: (key) => originals.get(key)?.value,
      delete: (key) => originals.delete(key),
      put: (key, value, options) => originals.set(key, { value, options }),
    },
    RATE_LIMITER: allow, ADMIN_TOKEN: randomBytes(32).toString("hex"),
    PROMOTIONS_ENABLED: "true", MAIL_FROM: "test@example.org", RESEND_API_KEY: "local-test",
  };
  crypto.subtle.timingSafeEqual = timingSafeEqual;
  t.after(() => { db.close(); delete crypto.subtle.timingSafeEqual; });
  const remote = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://api.resend.com/emails");
    mail.push(JSON.parse(options.body));
    return Response.json({ id: "accepted" });
  });
  function call(path, body, auth = env.ADMIN_TOKEN, source = origin) {
    const headers = {};
    if (source) headers.Origin = source;
    if (auth) headers.Authorization = "Bearer " + auth;
    return worker.fetch(new Request("https://example.org/" + path, {
      method: body === undefined ? "GET" : "POST", headers, body,
    }), env);
  }
  return { worker, db, originals, env, mail, remote: remote.mock, call };
}

function approval(start = today(), end = today(29), image) {
  const { deflateSync, crc32 } = require("node:zlib");
  function chunk(name, payload) {
    const bytes = Buffer.alloc(12 + payload.length);
    bytes.writeUInt32BE(payload.length);
    bytes.write(name, 4);
    payload.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  }
  const data = new FormData();
  data.set("start", start);
  data.set("end", end);
  data.set("image", new Blob(image ? [image] : [
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.from("00000440000001100806000000", "hex")),
    chunk("tEXt", Buffer.from("private metadata")),
    chunk("IDAT", deflateSync(Buffer.alloc((1088 * 4 + 1) * 272))),
    chunk("IEND", Buffer.alloc(0)),
  ], { type: "image/png" }));
  return data;
}

test("concurrent duplicates, failed storage, disabled intake and daily recipient limit", async (t) => {
  const { originals, env, db, mail } = await fixture(t);
  env.PROMOTIONS_ENABLED = "false";
  assert.equal((await send(application(), env)).status, 503);
  assert.equal(originals.size, 0);
  env.PROMOTIONS_ENABLED = "true";
  const responses = await Promise.all([send(application(), env), send(application(), env)]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 201]);
  const [receipt, duplicate] = await Promise.all(responses.map((r) => r.json()));
  assert.deepEqual(receipt, duplicate);
  assert.deepEqual(Object.keys(receipt), ["id"]);
  assert.match(receipt.id, /^[0-9a-f]{64}$/);
  const { value, options } = originals.get(receipt.id);
  assert.equal(Buffer.from(value).toString("base64"), png);
  const row = db.prepare("SELECT * FROM applications").get();
  assert.equal(row.expires - row.received, 30 * day);
  assert.equal(row.consent, "yes");
  assert.equal(row.transfer, "yes");
  assert.equal(options.expiration, Math.floor(row.expires / 1000));
  assert.equal((await send(application(), env)).status, 200);
  assert.equal(originals.size, 1);
  assert.equal(mail.length, 1);
  assert.equal(mail[0].to[0], "a@example.org");
  assert.ok(!mail[0].text.includes("소개"));
  assert.ok(mail[0].text.includes(receipt.id.slice(0, 12)));
  for (const [title, status] of [["two", 201], ["three", 201], ["four", 429]]) {
    assert.equal((await send(application({ title, email: "A@example.org" }), env)).status, status);
  }
  assert.equal(mail.length, 3);
  assert.equal(originals.size, 3);
  env.APPLICATIONS.put = async () => { throw new Error(); };
  assert.equal((await send(application({ email: "b@example.org" }), env)).status, 503);
  assert.equal(db.prepare("SELECT count(*) n FROM applications").get().n, 3);
});

test("private detail, source and decisions require bearer, email token reveals only its own status", async (t) => {
  const { env, call, mail } = await fixture(t);
  const { id } = await (await send(application(), env)).json();
  const { id: other } = await (await send(application({ email: "b@example.org" }), env)).json();
  const token = mail[0].text.split("#").pop();
  const detail = "admin/" + id;
  for (const path of ["admin", detail, detail + "/image", detail + "/review", detail + "/retry/received"]) {
    for (const auth of [null, id, token]) assert.equal((await call(path, undefined, auth)).status, 401);
  }
  assert.equal((await call("admin", undefined, env.ADMIN_TOKEN, "https://example.org")).status, 403);
  assert.equal((await call("admin").then((r) => r.json())).length, 2);
  assert.ok(!JSON.stringify(await (await call(detail)).json()).includes(token));
  assert.equal(Buffer.from(await (await call(detail + "/image")).arrayBuffer()).toString("base64"), png);
  for (const key of [id, id.slice(0, 12), other, token + other]) {
    assert.ok(!(await call("status", key, null)).ok);
  }
  assert.deepEqual(await (await call("status", token, null)).json(), { state: "received", receipt: id.slice(0, 12) });
  assert.equal((await call(detail + "/reject", "사유")).status, 409);
  assert.equal((await call(detail + "/approve", approval())).status, 409);
  assert.equal((await call(detail + "/review", "")).status, 204);
  for (const reason of ["  ", "a".repeat(301), "a\nb"]) {
    assert.equal((await call(detail + "/reject", reason)).status, 400);
  }
  const race = await Promise.all(["<script>", "일정"].map((reason) => call(detail + "/reject", reason)));
  assert.deepEqual(race.map((r) => r.status).sort(), [204, 409]);
  assert.equal(mail.length, 3);
  assert.equal(mail[2].html, undefined);
  const result = await (await call("status", token, null)).json();
  assert.equal(result.state, "rejected");
  assert.ok(mail[2].text.includes(result.reason));
  assert.equal((await (await call("status", mail[1].text.split("#").pop(), null)).json()).state, "received");
  delete env.ADMIN_TOKEN;
  assert.equal((await call(detail, undefined, token)).status, 401);
});

test("failed decision and lost receipt response survive retry races with stable payload and key", async (t) => {
  const { env, db, remote, call } = await fixture(t);
  remote.mockImplementationOnce(() => { throw new Error("network lost"); });
  const { id } = await (await send(application(), env)).json();
  const path = "admin/" + id;
  const detail = () => call(path).then((r) => r.json());
  assert.equal((await detail()).mail[0].state, "unknown");
  const retry = () => call(path + "/retry/received", "");
  assert.deepEqual((await Promise.all([retry(), retry()])).map((r) => r.status).sort(), [204, 409]);
  assert.equal((await retry()).status, 409);
  const attempts = remote.calls.map(({ arguments: [, opts] }) => [opts.headers["Idempotency-Key"], opts.body]);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal((await detail()).mail[0].state, "accepted");
  await call(path + "/review", "");
  remote.mockImplementationOnce(() => new Response(null, { status: 422 }));
  assert.equal((await call(path + "/reject", "일정 중복")).status, 204);
  assert.equal((await detail()).state, "rejected");
  assert.equal((await detail()).mail.find((m) => m.event === "rejected").state, "failed");
  remote.mockImplementationOnce(() => new Response(null, { status: 502 }));
  assert.equal((await call(path + "/retry/rejected", "")).status, 204);
  db.exec("UPDATE notifications SET first_attempt=0 WHERE event='rejected'");
  assert.equal((await call(path + "/retry/rejected", "")).status, 409);
  assert.equal((await detail()).mail.find((m) => m.event === "rejected").retry, false);
  assert.equal(remote.calls.length, 4);
});

test("approval serves a public projection to the real popup, withdrawal removes list and image", async (t) => {
  const { call, env, mail } = await fixture(t);
  const { id } = await (await send(application(), env)).json();
  const token = mail[0].text.split("#").pop();
  const path = "admin/" + id;
  const feed = () => call("promotions", undefined, null, null);
  await call(path + "/review", "");
  for (const body of [approval(today(-1)), approval(today(), today(30)), approval(today(2), today(1))]) {
    assert.equal((await call(path + "/approve", body)).status, 400);
  }
  assert.equal((await call(path + "/approve", approval(today(), today(), Buffer.from(png, "base64")))).status, 415);
  assert.deepEqual(await (await feed()).json(), []);
  const race = await Promise.all([call(path + "/approve", approval()), call(path + "/approve", approval())]);
  assert.deepEqual(race.map((r) => r.status).sort(), [204, 409]);
  assert.equal(mail.length, 2);
  assert.ok(mail[1].text.includes(today(29)));
  const response = await feed();
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
  const [entry] = await response.json();
  assert.deepEqual(Object.keys(entry).sort(), Object.keys(item).sort());
  assert.notEqual(entry.id, id);
  assert.equal((await call("status", entry.id, null)).status, 404);
  const image = "promotions/" + entry.image;
  const bytes = Buffer.from(await (await call(image, undefined, null, null)).arrayBuffer());
  assert.ok(!bytes.includes("private metadata"));
  assert.notEqual(bytes.toString("base64"), png);
  const status = await (await call("status", token, null)).json();
  assert.equal(status.state, "live");
  assert.equal(status.end, today(29));

  const el = () => Object.assign(new EventTarget(), { hidden: true });
  const link = Object.assign(el(), { replaceChildren(img) { this.img = img; } });
  const requests = [];
  const context = {
    module: {}, URL, AbortSignal, clearTimeout() {}, setTimeout() {},
    chrome: { storage: { local: { get: async () => ({}) } } },
    document: Object.assign(el(), { getElementById: (key) => key === "promotion-link" ? link : el() }),
    matchMedia: () => Object.assign(el(), { matches: true }),
    Image: class { naturalWidth = 1088; naturalHeight = 272; async decode() {} },
    fetch: async (url) => {
      if (url.endsWith(".json")) throw new Error("Pages unavailable");
      requests.push(url);
      return call(new URL(url).pathname.slice(1), undefined, null, null);
    },
  };
  require("node:vm").runInNewContext(fs.readFileSync(require.resolve("../src/promotion"), "utf8"), context);
  await context.module.exports.show();
  assert.deepEqual(requests, ["promotions", image].map((name) => "https://linkhu-promotions.nageunelab.workers.dev/" + name));
  assert.equal(link.href, item.url);
  assert.equal(link.img.alt, item.title);
  assert.equal((await call(path + "/withdraw", "")).status, 204);
  assert.deepEqual(await (await feed()).json(), []);
  assert.equal((await call(image)).status, 404);
  assert.equal((await call(path + "/retry/approved", "")).status, 409);
  assert.equal((await (await call("status", token, null)).json()).state, "withdrawn");
});

test("KST reservation, automatic expiry and scheduled cleanup protect every view", async (t) => {
  const { env, call, worker, db, mail } = await fixture(t);
  const now = Date.parse("2030-01-01T14:59:59Z");
  t.mock.method(Date, "now", () => now);
  const { id } = await (await send(application(), env)).json();
  const path = "admin/" + id;
  await call(path + "/review", "");
  assert.equal((await call(path + "/approve", approval(today(1), today(1)))).status, 204);
  const token = mail[0].text.split("#").pop();
  const status = () => call("status", token, null).then((r) => r.json());
  const list = () => call("promotions").then((r) => r.json());
  assert.equal((await status()).state, "approved");
  assert.deepEqual(await list(), []);
  Date.now.mock.mockImplementation(() => now + 1000);
  assert.equal((await status()).state, "live");
  const [entry] = await list();
  Date.now.mock.mockImplementation(() => now + day + 1000);
  assert.equal((await status()).state, "ended");
  assert.equal((await call("promotions/" + entry.image)).status, 404);
  Date.now.mock.mockImplementation(() => now + 30 * day);
  assert.equal((await call("status", token)).status, 404);
  assert.equal((await call(path)).status, 404);
  assert.equal((await call(path + "/image")).status, 404);
  await worker.scheduled({}, env);
  for (const table of ["applications", "notifications"]) {
    assert.equal(db.prepare("SELECT count(*) n FROM " + table).get().n, 0);
  }
});

test("stale send leases recover after interruptions without resending accepted mail", async (t) => {
  const { call, env, db, mail } = await fixture(t);
  const { id } = await (await send(application(), env)).json();
  const path = "admin/" + id;
  db.exec("UPDATE notifications SET state='sending', provider_id=NULL");
  assert.equal((await call(path + "/retry/received", "")).status, 409);
  db.exec("UPDATE notifications SET last_attempt=last_attempt-61000");
  const entry = await (await call(path)).json();
  assert.equal(entry.mail[0].state, "unknown");
  assert.ok(entry.mail[0].retry);
  assert.equal((await call(path + "/retry/received", "")).status, 204);
  assert.deepEqual(mail[0], mail[1]);
  assert.equal((await call(path + "/retry/received", "")).status, 409);
});

test("private Pages views do not persist credentials, render user HTML or enable analytics", () => {
  for (const page of ["admin", "status"]) {
    const dir = path.join(__dirname, "../landing/promote", page);
    const html = fs.readFileSync(path.join(dir, "index.html"), "utf8");
    const script = fs.readFileSync(path.join(dir, page + ".js"), "utf8");
    assert.match(html, /name="referrer" content="no-referrer"/);
    assert.match(html, /name="robots" content="noindex/);
    assert.match(html, /form-action 'none'/);
    assert.doesNotMatch(html + script, /googletagmanager|gtag\(|innerHTML|localStorage|sessionStorage|document.cookie/);
    if (page === "status") assert.match(script, /history\.replaceState[\s\S]*api\("status", token\)/);
  }
  const policy = fs.readFileSync(path.join(__dirname, "../landing/privacy/index.html"), "utf8");
  assert.match(policy, /Resend/);
  assert.match(policy, /발송일부터 30일간/);
});
