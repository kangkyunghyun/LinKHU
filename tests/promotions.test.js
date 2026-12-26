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
    start: "2099-03-01", end: "2099-03-10", email: "a@example.org",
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

test("only a confirmed write yields a receipt, duplicates reuse it and expire after 30 days", async () => {
  const entries = new Map();
  const env = {
    RATE_LIMITER: allow,
    APPLICATIONS: {
      get(key) { return entries.get(key); },
      put(key, value, options) {
        entries.set(key, { record: JSON.parse(value), options });
      },
    },
  };
  const response = await send(application(), env);
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);
  const result = await response.json();
  assert.deepEqual(Object.keys(result), ["id"]);
  assert.match(result.id, /^[0-9a-f]{64}$/);
  const { record, options } = entries.get(result.id);
  assert.equal(record.image.base64, png);
  assert.equal(record.email, "a@example.org");
  assert.equal(options.expirationTtl, 2592000);
  const retry = await send(application(), env);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), result);
  assert.equal(entries.size, 1);
  env.APPLICATIONS.put = async () => { throw new Error("write failed"); };
  assert.equal((await send(application({ title: "다른 신청" }), env)).status, 503);
});

test("no public read, other origins, bad files, bad fields or excessive requests", async () => {
  const env = { RATE_LIMITER: allow };
  assert.equal((await send(null, env, "OPTIONS")).status, 204);
  assert.equal((await send(null, env, "GET")).status, 405);
  const denied = await send(application(), env, "POST", origin + ".example.org");
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("Access-Control-Allow-Origin"), null);
  for (const change of [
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
    Image: class { async decode() {} },
    clearTimeout() {}, setTimeout() {},
    async fetch(url) {
      requests.push(url);
      if (url.endsWith(".json")) return Response.json(slides);
      return { ok: !url.endsWith("broken.png"), blob: () => new Blob(["img"], { type: "image/png" }) };
    },
  };
  require("node:vm").runInNewContext(fs.readFileSync(require.resolve("../src/promotion"), "utf8"), context);
  await context.module.exports.show();
  assert.equal(box.hidden, false);
  assert.equal(link.href, slides[1].url);
  assert.equal(link.firstElementChild.alt, "first");
  assert.equal(requests.length, 3);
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
