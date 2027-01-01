const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomBytes } = require("node:crypto");

const origin = "https://intake.example.org";
const date = "2000-01-01";
const formOrigin = "https://linkhu.nageunelab.com";
const notice = { origin, date };
const today = () => new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAQAAAABCAYAAAD5PA/NAAAADElEQVR4AWJiQAMAAAAA//+ooHklAAAABklEQVQDAAAzAAMJRmEdAAAAAElFTkSuQmCC", "base64");

const confirmation = "1".repeat(32);
const proof = token => token + "." + confirmation;

function application(generation, changes = {}) {
  const form = new FormData();
  const data = { generation, confirmation, title: "동아리", category: "동아리", url: "https://example.org",
    description: "소개", start: today(), end: today(), email: "test@example.org",
    image: new Blob([png], { type: "image/png" }), consent: "yes", transfer: "yes", policy: date, ...changes };
  for (const [name, value] of Object.entries(data)) form.set(name, value);
  return form;
}

async function fixture(t, approved = notice, enabled = true, policy) {
  const { openStore, createApp } = await import("../server/direct.mjs");
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "direct-")));
  const mail = [];
  const audit = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-")));
  const config = { OPERATOR_ID: "op-test", AUDIT_YEARS: "1", CLI_IP: "192.0.2.9", AUDIT_DIR: audit,
    ORIGIN: origin, ADMIN_IP: "192.0.2.5", ADMIN_TOKEN: randomBytes(32).toString("hex"),
    PROMOTIONS_ENABLED: String(enabled), PROMOTIONS_POLICY_DATE: date, MAIL_FROM: "sender@example.org",
    RESEND_API_KEY: randomBytes(32).toString("hex") };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://api.resend.com/emails");
    mail.push({ ...JSON.parse(options.body), key: options.headers["Idempotency-Key"] });
    return Response.json({ id: "accepted" });
  });
  const f = { config, mail, dir };
  t.after(() => { f.store?.db.close(); fs.rmSync(dir, { recursive: true }); fs.rmSync(audit, { recursive: true }); });
  // Simulate independent approval only for these offline synthetic pairs.
  f.pin = () => {
    const digest = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    config.DATA_SHA256 = digest(path.join(dir, "intake.sqlite"));
    config.AUDIT_SHA256 = digest(path.join(audit, "audit.sqlite"));
    return config;
  };
  f.start = async init => {
    f.store?.db.close();
    f.store = null;
    f.store = openStore(dir, init, init ? config : f.pin());
    f.app = await createApp(f.store, config, approved, policy);
  };
  await f.start(true);
  f.call = (route, body, ip = config.ADMIN_IP, headers = {}) => {
    const source = ["/intake", "/applications", "/status", "/rights"].includes(route) ? { Origin: formOrigin } : { "X-LinKHU": "1", Origin: origin };
    return f.app.handle(new Request(origin + route, {
      method: body === undefined ? "GET" : "POST", body, headers: { ...source, ...headers },
    }), ip);
  };
  f.admin = (route, body) => f.call("/admin" + route, body, config.ADMIN_IP, { Authorization: "Bearer " + config.ADMIN_TOKEN });
  f.events = () => f.store.db.prepare("SELECT * FROM audit.events ORDER BY seq").all();
  f.generation = async () => (await (await f.call("/intake")).json()).generation;
  return f;
}

test("direct server cannot open intake with the old preview or disclose files", async t => {
  const f = await fixture(t, null);
  for (const route of ["/intake", "/applications"]) {
    assert.equal((await f.call(route, route === "/intake" ? undefined : application("x"))).status, 503);
  }
  assert.equal((await f.call("/status", proof("a".repeat(64)))).status, 503);
  assert.equal(f.mail.length, 0);
  assert.equal((await f.call("/promote/")).status, 404);
  for (const route of ["/db.sqlite", "/server/direct.mjs", "/workers/promotions.sql", "/promote/?a", "/promotions"]) {
    assert.equal((await f.call(route)).status, 404);
  }
});

test("direct receipt, confidential review, status, stop, erase and stale generation", async t => {
  const f = await fixture(t);
  const g = await f.generation();
  assert.match(g, /^[a-f0-9]{32}$/);
  const responses = await Promise.all([0, 1].map(() => f.call("/applications", application(g))));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 201]);
  const [{ id }, again] = await Promise.all(responses.map(r => r.json()));
  assert.equal(again.id, id);
  assert.equal(f.mail.length, 1);
  const link = f.mail[0].text.split("\n").at(-1);
  assert.ok(link.startsWith(formOrigin + "/promote/status/#v2."));
  const token = link.split("#v2.")[1];
  await f.start(false);
  assert.equal((await f.call("/admin")).status, 401);
  assert.equal((await f.call("/admin", undefined, "192.0.2.1", {
    Authorization: "Bearer " + f.config.ADMIN_TOKEN, "X-Forwarded-For": "127.0.0.1",
  })).status, 403);
  assert.deepEqual(Buffer.from(await (await f.admin("/" + id + "/image")).arrayBuffer()), png);
  assert.equal((await f.admin("/" + id + "/review", "")).status, 204);
  assert.equal((await f.admin("/" + id + "/reject", "시험 사유")).status, 204);
  assert.equal(f.mail.length, 2);
  assert.equal((await (await f.call("/status", proof(token))).json()).reason, "게시 기준을 충족하지 않았어요.");
  assert.match(f.mail[0].subject, /접수/);
  assert.match(f.mail[1].subject, /검토 결과/);
  assert.notEqual(f.mail[0].key, f.mail[1].key);
  for (const { subject, text, key } of f.mail) {
    assert.match(text, /privacy@nageunelab\.com/);
    assert.match(key, /^[a-f0-9]{64}$/);
    assert.doesNotMatch(subject + text, /승인|반려|철회|시험 사유|동아리|접수 번호|소개/);
    for (const value of [id.slice(0, 12), confirmation, today(), origin, "test@example.org"]) {
      assert.ok(!(subject + text + key).includes(value));
    }
  }
  const { received } = await (await f.admin("/" + id)).json();
  assert.equal(f.store.restrict(id, received + 1, "stopped"), 0);
  assert.equal(f.store.restrict(id, received, "stopped"), 1);
  assert.equal((await f.call("/status", proof(token))).status, 404);
  assert.equal((await f.admin("/" + id + "/image")).status, 404);
  assert.equal((await f.call("/applications", application(g))).status, 409);
  const { record_key } = f.store.db.prepare("SELECT record_key FROM originals").get();
  assert.equal(f.store.erase(id, received), 1);
  const events = f.events();
  assert.deepEqual(events.filter(e => e.task === "auth").map(e => [e.actor, e.peer, e.outcome]),
    [[null, f.config.ADMIN_IP, "401"], [null, "192.0.2.1", "403"]]);
  for (const [task, outcome] of [["image", "200"], ["review", "204"], ["reject", "204"], ["detail", "200"],
    ["image", "404"], ["stopped", "unchanged"], ["stopped", "changed"], ["erase", "changed"]]) {
    const event = events.find(e => e.task === task && e.outcome === outcome);
    assert.deepEqual(JSON.parse(event.targets), [record_key]);
    assert.equal(event.actor, f.config.OPERATOR_ID);
    assert.equal(event.peer, ["stopped", "erase"].includes(task) ? f.config.CLI_IP : f.config.ADMIN_IP);
    assert.ok(Math.abs(event.at - Math.floor(Date.now() / 1000)) < 60);
    assert.ok(event.retain_until >= event.at + 365 * 86400);
    assert.ok(events.some(e => e.operation === event.operation && e.outcome === "start"));
  }
  const audit = JSON.stringify(events);
  for (const value of [token, id.slice(0, 12), f.config.ADMIN_TOKEN, confirmation, "동아리", "시험 사유",
    "test@example.org", "/admin", "https:", png.toString("base64"), f.mail[0].key]) assert.ok(!audit.includes(value));
  assert.ok(!JSON.stringify(f.mail).includes(record_key));
  assert.equal((await f.call("/status", proof(token))).status, 404);
  assert.notEqual(await f.generation(), g);
  assert.equal((await f.call("/applications", application(g))).status, 409);
  assert.equal(f.mail.length, 2);
  for (const table of ["applications", "originals", "notifications"]) {
    assert.equal(f.store.db.prepare("SELECT count(*) n FROM " + table).get().n, 0);
  }
});

test("direct pages and APIs isolate the two allowed origins and limit only the socket peer", async t => {
  const f = await fixture(t);
  const visitor = "192.0.2.2";
  for (const route of ["/promote/admin/", "/promote/admin/admin.js", "/admin"]) {
    assert.equal((await f.call(route, undefined, visitor, { "X-Forwarded-For": f.config.ADMIN_IP })).status, 403);
  }
  assert.equal((await f.call("/promote/status/")).status, 404);
  const route = "/promote/admin/";
  const adminPage = await f.call(route);
  assert.equal(adminPage.headers.get("Referrer-Policy"), "no-referrer");
  assert.match(adminPage.headers.get("Content-Security-Policy"), /connect-src 'self'/);
  assert.equal(adminPage.headers.get("Access-Control-Allow-Origin"), null);
  const html = await adminPage.text();
  assert.match(html, /<html lang="ko" data-direct>/);
  assert.match(html, /id="rights-queue"/);
  for (const [, src] of html.matchAll(/<(?:link|script|img) [^>]*(?:src|href)="([^"]+)"/g)) {
    const asset = new URL(src, origin + route);
    assert.equal(asset.origin, origin);
    assert.equal((await f.call(asset.pathname)).status, 200);
  }
  assert.equal((await f.call("/intake", undefined, visitor, { Origin: origin })).status, 403);
  assert.equal((await f.call("/applications", application("x"), visitor, { Origin: "null" })).status, 403);
  for (const source of [origin, "null", formOrigin + ".example.org"]) {
    const blocked = await f.call("/status", "x", visitor, { Origin: source });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.headers.get("Access-Control-Allow-Origin"), null);
  }
  const response = await f.call("/status", "x", visitor);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), formOrigin);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  for (let i = 0; i < 6; i++) {
    const res = await f.call("/intake", undefined, visitor, { "CF-Connecting-IP": "192.0.2." + i });
    assert.equal(res.status, i === 5 ? 429 : 200);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), formOrigin);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
  }
  assert.equal((await f.call("/status", "x", visitor)).status, 404);
  assert.equal(f.mail.length, 0);
});

test("direct storage fails closed on missing, public or inconsistent files and incomplete writes", async t => {
  const { openStore } = await import("../server/direct.mjs");
  const f = await fixture(t);
  assert.throws(() => openStore(f.dir, true, f.config));
  const g = await f.generation();
  const { db } = f.store;
  db.exec("CREATE TRIGGER fault BEFORE INSERT ON originals BEGIN SELECT raise(ABORT, 'fault'); END");
  assert.equal((await f.call("/applications", application(g))).status, 503);
  assert.equal(f.mail.length, 0);
  for (const table of ["applications", "notifications", "originals"]) {
    assert.equal(db.prepare("SELECT count(*) n FROM " + table).get().n, 0);
  }
  db.exec("DROP TRIGGER fault");
  assert.equal((await f.call("/applications", application(g))).status, 201);
  db.exec("DELETE FROM originals");
  db.close();
  f.store = null;
  assert.throws(() => openStore(f.dir, false, f.pin()), /Invalid promotion/);
  const file = path.join(f.dir, "intake.sqlite");
  fs.chmodSync(file, 0o644);
  assert.throws(() => openStore(f.dir, false, f.config), /Private database/);
  fs.unlinkSync(file);
  assert.throws(() => openStore(f.dir, false, f.config), { code: "ENOENT" });
});

function chunk(type, payload) {
  const { crc32 } = require("node:zlib");
  const bytes = Buffer.alloc(12 + payload.length);
  bytes.writeUInt32BE(payload.length);
  bytes.write(type, 4);
  payload.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

test("2 MiB originals, bounded approval, withdrawal and restart expiry use the same private database", async t => {
  const f = await fixture(t);
  const g = await f.generation();
  const upload = size => new Blob([png.subarray(0, 33), chunk("tEXt", Buffer.alloc(size - png.length - 12)), png.subarray(33)], { type: "image/png" });
  assert.equal((await f.call("/applications", application(g, { image: upload(2097153) }))).status, 400);
  const res = await f.call("/applications", application(g, { image: upload(2097152) }));
  assert.equal(res.status, 201);
  const { id } = await res.json();
  const { db } = f.store;
  const row = db.prepare("SELECT * FROM applications").get();
  assert.equal(row.expires - row.received, 30 * 86400000);
  assert.equal((await (await f.admin("/" + id + "/image")).arrayBuffer()).byteLength, 2097152);
  assert.equal((await f.admin("/" + id + "/review", "")).status, 204);
  const clean = Buffer.concat([png.subarray(0, 8), chunk("IHDR", Buffer.from("00000440000001100806000000", "hex")),
    chunk("IDAT", require("node:zlib").deflateSync(Buffer.alloc(4353 * 272))), png.subarray(-12)]);
  const approve = size => {
    const form = new FormData();
    form.set("start", today());
    form.set("end", today());
    form.set("image", new Blob([clean.subarray(0, 33), chunk("tEXt", Buffer.alloc(size - clean.length - 12)),
      clean.subarray(33)], { type: "image/png" }));
    return f.admin("/" + id + "/approve", form);
  };
  assert.equal((await approve(1400001)).status, 415);
  assert.equal(f.mail.length, 1);
  assert.equal((await approve(1400000)).status, 204);
  assert.equal(db.prepare("SELECT publication FROM applications").get().publication, clean.toString("base64"));
  assert.equal((await (await f.call("/status", proof(row.token))).json()).state, "approved");
  assert.equal(f.store.restrict(id, row.received, "publication"), 1);
  assert.equal(f.store.erase(id, row.received), 0);
  assert.equal((await f.admin("/" + id + "/withdraw", "")).status, 204);
  assert.equal(f.mail.length, 3);
  assert.equal(f.mail[1].subject, f.mail[2].subject);
  assert.equal(f.mail[1].text, f.mail[2].text);
  assert.notEqual(f.mail[1].key, f.mail[2].key);
  for (const { text, subject } of f.mail) {
    assert.doesNotMatch(text + subject, /승인|철회|반려|\d{4}-\d{2}-\d{2}/);
  }
  assert.equal(db.prepare("SELECT publication FROM applications").get().publication, null);
  db.exec("UPDATE applications SET expires=0");
  assert.equal((await f.call("/status", proof(row.token))).status, 404);
  await f.start(false);
  for (const table of ["applications", "notifications", "originals"]) {
    assert.equal(f.store.db.prepare("SELECT count(*) n FROM " + table).get().n, 0);
  }
  assert.equal(await f.generation(), g);
  for (const task of ["approve", "publication", "withdraw", "expire"]) {
    assert.ok(f.events().some(e => e.task === task && ["204", "changed", "removed"].includes(e.outcome)));
  }
});

test("direct retries preserve uncertainty, the idempotency key and the hold on early deletion", async t => {
  const f = await fixture(t);
  const g = await f.generation();
  const attempts = [];
  globalThis.fetch.mock.mockImplementation(async (_, options) => {
    attempts.push([options.headers["Idempotency-Key"], options.body]);
    if (attempts.length === 1) throw Error("offline");
    return new Response(null, { status: 429 });
  });
  const { id } = await (await f.call("/applications", application(g))).json();
  await f.start(false);
  assert.equal((await f.call("/applications", application(g))).status, 200);
  assert.equal(attempts.length, 1);
  assert.equal((await f.admin("/" + id + "/retry/received", "1")).status, 502);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  const { received, mail } = await (await f.admin("/" + id)).json();
  assert.equal(mail[0].state, "unknown");
  assert.equal(f.store.restrict(id, received, "stopped"), 1);
  assert.equal((await f.admin("/" + id + "/retry/received", "2")).status, 404);
  assert.equal(f.store.erase(id, received), 0);
  assert.equal(attempts.length, 2);
  f.store.db.exec("UPDATE applications SET expires=0");
  await f.app.expire();
  const events = f.events();
  assert.deepEqual(events.filter(e => e.task === "retry-receipt" && /^\d+$/.test(e.outcome)).map(e => e.outcome), ["502", "404"]);
  const expiry = events.find(e => e.task === "expire");
  assert.equal(expiry.actor, null);
  assert.equal(expiry.peer, null);
  assert.equal(expiry.targets, events.find(e => e.task === "stopped" && e.outcome === "changed").targets);
  assert.notEqual(await f.generation(), g);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM originals").get().n, 0);
});

test("parallel direct submissions enforce the active quota without orphan images", async t => {
  const f = await fixture(t);
  const g = await f.generation();
  const post = title => f.call("/applications", application(g, { title }));
  const res = await Promise.all(["A", "B", "C", "D"].map(post));
  assert.deepEqual(res.map(r => r.status).sort(), [201, 201, 201, 429]);
  const { db } = f.store;
  const { id, received } = db.prepare("SELECT id, received FROM applications LIMIT 1").get();
  assert.equal(f.store.restrict(id, received, "publication"), 1);
  assert.equal((await post("E")).status, 429);
  assert.equal(f.store.restrict(id, received, "stopped"), 1);
  await f.start(false);
  assert.equal((await post("E")).status, 201);
  assert.equal((await post("F")).status, 429);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM originals").get().n, 4);
  assert.equal(f.mail.length, 4);
});

test("configuration cannot replace the reviewed origin and effective date", async t => {
  const { createApp } = await import("../server/direct.mjs");
  const f = await fixture(t);
  for (const [settings, approval] of [
    [{}, null], [{}, { origin: formOrigin, date }], [{ PROMOTIONS_POLICY_DATE: "2000-01-02" }, notice],
    [{ PROMOTIONS_ENABLED: "false" }, notice], [{ RESEND_API_KEY: "" }, notice],
    [{ PROMOTIONS_POLICY_DATE: "2999-01-01" }, { origin, date: "2999-01-01" }],
  ]) {
    f.app = await createApp(f.store, { ...f.config, ...settings }, approval);
    assert.equal((await f.call("/intake")).status, 503);
    assert.equal((await f.call("/applications", application("x"))).status, 503);
  }
  assert.equal(f.mail.length, 0);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM applications").get().n, 0);
  await assert.rejects(createApp(f.store, { ...f.config, ORIGIN: "http://example.org" }, notice));
  await assert.rejects(createApp(f.store, { ...f.config, ADMIN_TOKEN: "" }, notice));
});

test("only the pinned ingress may supply HTTPS, host and one client IP for multipart and review", async t => {
  const { listener } = await import("../server/direct.mjs");
  const { createServer } = require("node:http");
  const { Duplex } = require("node:stream");
  const { once } = require("node:events");
  const f = await fixture(t, notice, true, rightsPolicy);
  f.config.RIGHTS_ENABLED = "true";
  const proxy = "10.42.0.2";
  for (const invalid of [undefined, "", "0.0.0.0", "10.0.0.0/8", "127.0.0.1", "192.0.2.1"]) {
    assert.throws(() => listener(f.app, invalid));
  }
  const server = createServer(listener(f.app, proxy));
  // Feed the real HTTP parser without opening a port or requiring a certificate.
  async function request(line, headers, bytes = Buffer.alloc(0), peer = proxy) {
    const chunks = [];
    const socket = new Duplex({
      read() {},
      write(data, encoding, done) { chunks.push(Buffer.from(data)); done(); },
    });
    socket.remoteAddress = peer;
    const finished = once(socket, "finish");
    server.emit("connection", socket);
    socket.push(Buffer.from(line + " HTTP/1.1\r\nConnection: close\r\n" + headers + "\r\n\r\n"));
    if (bytes.length) socket.push(bytes);
    await finished;
    socket.destroy();
    return Buffer.concat(chunks).toString();
  }
  const host = "Host: intake.example.org";
  const forward = (ip) => [host, "X-Forwarded-Host: intake.example.org", "X-Forwarded-Proto: https",
    "X-Forwarded-For: " + ip].join("\r\n");
  const get = (ip) => forward(ip) + "\r\nOrigin: " + formOrigin;
  const visitor = "192.0.2.8";
  assert.match(await request("GET /intake", "Host: other.example.org"), /^HTTP\/1.1 400/);
  assert.match(await request("GET /intake", get(visitor), undefined, visitor), /^HTTP\/1.1 403/);
  for (const invalid of [host, forward(visitor).replace("https", "http"), forward(visitor + ", " + proxy),
    forward(proxy), forward("10.0.1.1"), forward("::ffff:192.0.2.8"),
    forward(visitor) + "\r\nX-Real-IP: 192.0.2.9", forward(visitor) + "\r\nX-Forwarded-Port: 80",
    forward(visitor).replace("Forwarded-Host: intake", "Forwarded-Host: other"),
    forward(visitor) + "\r\nX-Forwarded-For: " + f.config.ADMIN_IP]) {
    assert.match(await request("GET /intake", invalid + "\r\nOrigin: " + formOrigin), /^HTTP\/1.1 403/);
  }
  assert.match(await request("GET /promote/../intake", get(visitor)), /^HTTP\/1.1 400/);
  for (let i = 0; i < 6; i++) {
    assert.match(await request("GET /intake", get("198.51.100." + (i + 1))), /^HTTP\/1.1 200/);
    assert.match(await request("GET /intake", get(visitor)), i < 5 ? /^HTTP\/1.1 200/ : /^HTTP\/1.1 429/);
  }
  const auth = "\r\nX-LinKHU: 1\r\nAuthorization: Bearer " + f.config.ADMIN_TOKEN;
  assert.match(await request("GET /admin", forward(f.config.ADMIN_IP) + "\r\nX-LinKHU: 1"), /^HTTP\/1.1 401/);
  assert.match(await request("GET /admin", forward(visitor) + auth), /^HTTP\/1.1 403/);
  assert.match(await request("GET /admin", forward(f.config.ADMIN_IP) + auth), /^HTTP\/1.1 200/);
  const checkRights = await request("GET /rights", get(visitor));
  assert.match(checkRights, /^HTTP\/1.1 200/);
  const bytesRights = Buffer.from(JSON.stringify(rightsData(f.store.rightsGeneration())));
  const send = source => request("POST /rights", [source, "Content-Type: text/plain;charset=UTF-8",
    "Content-Length: " + bytesRights.length].join("\r\n"), bytesRights);
  assert.match(await send(forward(visitor)), /^HTTP\/1.1 403/);
  assert.match(await send(get(visitor)), /^HTTP\/1.1 204/);
  assert.match(await request("GET /admin/rights/0", forward(visitor) + auth), /^HTTP\/1.1 403/);
  assert.match(await request("GET /admin/rights/0", forward(f.config.ADMIN_IP) + auth), /rights@example.org/);
  assert.equal(f.mail.length, 0);
  const body = new Response(application(await f.generation()));
  const bytes = Buffer.from(await body.arrayBuffer());
  const upload = (data = bytes) => request("POST /applications", [forward(visitor), "Origin: " + formOrigin,
    "Content-Type: " + body.headers.get("Content-Type"), "Content-Length: " + data.length].join("\r\n"), data);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  globalThis.fetch.mock.mockImplementationOnce(async (url, options) => {
    started.resolve();
    await finish.promise;
    f.mail.push(JSON.parse(options.body));
    return Response.json({ id: "mock" });
  });
  // Drop a body mid-read. Once the socket closes the next valid upload can proceed.
  const partial = new Duplex({ read() {}, write(data, encoding, done) { done(); } });
  partial.remoteAddress = proxy;
  server.emit("connection", partial);
  partial.push(Buffer.from("POST /applications HTTP/1.1\r\n" + get("192.0.2.21") +
    "\r\nContent-Type: " + body.headers.get("Content-Type") + "\r\nContent-Length: " + bytes.length + "\r\n\r\nx"));
  await new Promise(setImmediate);
  assert.match(await upload(), /^HTTP\/1.1 503/);
  partial.destroy();
  await once(partial, "close");
  await new Promise(setImmediate);
  const first = upload();
  await started.promise;
  const id = f.store.db.prepare("SELECT id FROM applications").get().id;
  for (let i = 0; i < 6; i++) assert.match(await upload(), /^HTTP\/1.1 503/);
  assert.match(await request("POST /admin/" + id + "/approve", forward(f.config.ADMIN_IP) + auth + "\r\nOrigin: " + origin + "\r\nContent-Length: 0"), /^HTTP\/1.1 503/);
  assert.match(await request("GET /admin/" + id + "/image", forward(f.config.ADMIN_IP) + auth), /^HTTP\/1.1 503/);
  assert.deepEqual(f.events().filter(e => e.outcome === "503").map(e => e.task), ["approve", "image"]);
  finish.resolve();
  const response = await first;
  assert.match(await upload(Buffer.from("invalid")), /^HTTP\/1.1 400/);
  assert.match(await upload(), /^HTTP\/1.1 200/);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM applications").get().n, 1);
  assert.match(response, /^HTTP\/1.1 201/);
  assert.equal(f.mail.length, 1);
  const token = f.mail[0].text.split("#v2.")[1];
  const lookup = (value, source) => request("POST /status", [forward(visitor), "Origin: " + source,
    "Content-Type: text/plain;charset=UTF-8", "Content-Length: " + value.length].join("\r\n"), Buffer.from(value));
  assert.match(await lookup(token, formOrigin), /^HTTP\/1.1 404/);
  assert.match(await lookup(proof(token), origin), /^HTTP\/1.1 403/);
  const result = await lookup(proof(token), formOrigin);
  assert.match(result, /^HTTP\/1.1 200/);
  assert.ok(result.toLowerCase().includes("access-control-allow-origin: " + formOrigin));
  assert.ok(result.includes('{"state":"received"}'));
  assert.ok(!result.includes(token) && !result.includes(confirmation));
});

for (const missing of ["received", "rejected", "approved", "withdrawn"]) {
  test("restoration blocks a missing " + missing + " notification", async t => {
    const { openStore } = await import("../server/direct.mjs");
    const f = await fixture(t);
    await f.call("/applications", application(await f.generation()));
    const { db } = f.store;
    if (missing === "rejected") db.exec("UPDATE applications SET state='rejected'");
    if (["approved", "withdrawn"].includes(missing)) {
      db.exec("UPDATE applications SET state='approved'; UPDATE applications SET state='withdrawn'");
    }
    db.prepare("DELETE FROM notifications WHERE event=?").run(missing);
    db.close();
    f.store = null;
    assert.throws(() => openStore(f.dir, false, f.pin()), /Invalid promotion/);
    assert.equal(f.mail.length, 1);
  });
}

test("erased application and original markers leave the current SQLite file", async t => {
  const f = await fixture(t);
  const marker = "unique-synthetic-marker";
  const original = Buffer.concat([png.subarray(0, 33), chunk("tEXt", Buffer.from(marker)), png.subarray(33)]);
  await f.call("/applications", application(await f.generation(), {
    description: "unique-synthetic-description", image: new Blob([original], { type: "image/png" }),
  }));
  const { db } = f.store;
  const { id, received } = db.prepare("SELECT id, received FROM applications").get();
  const file = () => fs.readFileSync(path.join(f.dir, "intake.sqlite"));
  const markers = [marker, "unique-synthetic-description", id];
  assert.ok(markers.every(value => file().includes(value)));
  assert.equal(f.store.restrict(id, received, "stopped"), 1);
  assert.equal(f.store.erase(id, received), 1);
  await f.start(false);
  assert.deepEqual(fs.readdirSync(f.dir), ["intake.sqlite"]);
  assert.ok(markers.every(value => !file().includes(value)));
});

for (const accepted of [true, false]) {
  test("disconnect before shutdown settles " + (accepted ? "acceptance" : "uncertainty"), async t => {
    const { listener } = await import("../server/direct.mjs");
    const { createServer } = require("node:http");
    const { Duplex } = require("node:stream");
    const { once } = require("node:events");
    const f = await fixture(t);
    const proxy = "10.42.0.2";
    const handle = listener(f.app, proxy);
    const server = createServer(handle);
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    globalThis.fetch.mock.mockImplementation(() => { started.resolve(); return finish.promise; });
    const body = new Response(application(await f.generation()));
    const bytes = Buffer.from(await body.arrayBuffer());
    const socket = new Duplex({ read() {}, write(data, encoding, done) { done(); } });
    socket.remoteAddress = proxy;
    server.emit("connection", socket);
    socket.push(Buffer.from(["POST /applications HTTP/1.1", "Host: intake.example.org", "Origin: " + formOrigin,
      "X-Forwarded-Host: intake.example.org", "X-Forwarded-Proto: https", "X-Forwarded-For: 192.0.2.6",
      "Content-Type: " + body.headers.get("content-type"), "Content-Length: " + bytes.length, "", ""].join("\r\n")));
    socket.push(bytes);
    await started.promise;
    socket.destroy();
    await once(socket, "close");
    const drained = handle.drain();
    const stopped = new Promise(resolve => server.close(async () => {
      await drained;
      f.store.db.close();
      f.store = null;
      resolve();
    }));
    await new Promise(setImmediate);
    if (accepted) finish.resolve(Response.json({ id: "mock" }));
    else finish.reject(Error("unconfirmed"));
    await stopped;
    await f.start(false);
    assert.equal(f.store.db.prepare("SELECT state FROM notifications").get().state, accepted ? "accepted" : "unknown");
    assert.equal((await f.call("/applications", application(await f.generation()))).status, 200);
    assert.equal(globalThis.fetch.mock.callCount(), 1);
  });
}

test("a shared fixed window drops IP counts for failed lookups and intake checks", async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (let i = 0; i < 5; i++) {
    assert.equal((await f.call("/status", "invalid")).status, 404);
    assert.equal((await f.call("/intake")).status, 200);
  }
  t.mock.timers.tick(59999);
  assert.equal((await f.call("/status", "invalid")).status, 429);
  assert.equal((await f.call("/intake")).status, 429);
  t.mock.timers.tick(1);
  assert.equal((await f.call("/status", "invalid")).status, 404);
  assert.equal((await f.call("/intake")).status, 200);
  assert.equal(f.mail.length, 0);
});

test("a lost receipt requires the original proof and an email alone cannot recover it", async t => {
  const f = await fixture(t);
  const g = await f.generation();
  const other = "2".repeat(32);
  const submit = code => f.call("/applications", application(g, { confirmation: code }));
  const first = await submit(confirmation);
  assert.equal(first.status, 201);
  const { id } = await first.json();
  const token = f.mail[0].text.split("#v2.")[1];
  await f.start(false);
  const duplicate = await submit(other);
  assert.equal(duplicate.status, 409);
  assert.equal(await duplicate.text(), "");
  const retry = await submit(confirmation);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { id });
  assert.equal(f.mail.length, 1);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM originals").get().n, 1);
  const { confirmation_hash } = f.store.db.prepare("SELECT confirmation_hash FROM applications").get();
  assert.equal(confirmation_hash, require("node:crypto").createHash("sha256").update(confirmation).digest("hex"));
  for (const invalid of [null, Buffer.from(confirmation_hash), confirmation_hash + "\0", "Z".repeat(64)]) {
    assert.throws(() => f.store.db.prepare("UPDATE applications SET confirmation_hash=? WHERE id=?").run(invalid, id),
      /CHECK constraint/);
  }
  const admin = await (await f.admin("/" + id)).text();
  assert.ok(!admin.includes(confirmation_hash) && !admin.includes(confirmation) && !admin.includes(token));
  for (const body of [token, id, token + "." + other, proof(id), proof(token) + "0"]) {
    const response = await f.call("/status", body);
    assert.equal(response.status, 404);
    assert.equal(await response.text(), "");
  }
  assert.equal((await f.call("/status", proof(token))).status, 429);
  const result = await f.call("/status", proof(token), "192.0.2.9");
  assert.deepEqual(await result.json(), { state: "received" });
  for (const bad of ["", "z".repeat(32)]) assert.equal((await submit(bad)).status, 400);
});

test("lookup pairs are bound to one application even after intake is paused", async t => {
  const f = await fixture(t);
  const g = await f.generation();
  const legacy = application(g);
  legacy.delete("confirmation");
  assert.equal((await f.call("/applications", legacy)).status, 400);
  const second = "b".repeat(32);
  for (const [title, code] of [["A", confirmation], ["B", second]]) {
    assert.equal((await f.call("/applications", application(g, { title, confirmation: code }))).status, 201);
  }
  const [a, b] = f.mail.map(mail => mail.text.split("#v2.")[1]);
  f.config.PROMOTIONS_ENABLED = "false";
  await f.start(false);
  for (const body of [a + "." + second, proof(b), "", "a".repeat(96)]) {
    const res = await f.call("/status", body);
    assert.equal(res.status, 404);
    assert.equal(await res.text(), "");
  }
  const result = await f.call("/status", b + "." + second);
  assert.deepEqual(await result.json(), { state: "received" });
  assert.equal(f.mail.length, 2);
});

test("only actual list members have independent audit keys, retained after deletion", async t => {
  const f = await fixture(t);
  const g = await f.generation();
  const { db } = f.store;
  const initial = f.events().length;
  for (const title of ["A", "B", "C"]) assert.equal((await f.call("/applications", application(g, { title }))).status, 201);
  const rows = db.prepare("SELECT id, received, record_key, token FROM originals JOIN applications USING(id) ORDER BY title").all();
  assert.equal((await f.call("/status", proof(rows[0].token))).status, 200);
  assert.equal(f.events().length, initial);
  assert.equal(new Set(rows.map(row => row.record_key)).size, 3);
  const [a, b, c] = rows;
  assert.equal(f.store.restrict(c.id, c.received, "stopped"), 1);
  const list = await (await f.admin("")).json();
  assert.deepEqual(list.map(row => row.id).sort(), [a.id, b.id].sort());
  const keys = JSON.parse(f.events().at(-1).targets);
  assert.deepEqual(keys, list.map(item => rows.find(row => row.id === item.id).record_key));
  assert.ok(!JSON.stringify(list).includes(a.record_key));
  assert.equal((await f.call("/status", proof(a.record_key))).status, 404);
  assert.throws(() => db.exec("DELETE FROM audit.events"), /append only/);
  assert.throws(() => db.exec("UPDATE audit.events SET actor=NULL"), /append only/);
  assert.equal(f.store.erase(c.id, c.received), 1);
  await f.start(false);
  assert.ok(f.events().some(e => e.task === "erase" && e.targets === JSON.stringify([c.record_key])));
});

for (const outcome of ["start", "200", "change", "changed", "removed"]) {
  test("audit failure blocks disclosure or rolls back " + outcome, async t => {
    const f = await fixture(t);
    const g = await f.generation();
    const { id } = await (await f.call("/applications", application(g))).json();
    const { db } = f.store;
    const { received } = db.prepare("SELECT received FROM applications").get();
    if (outcome === "changed" || outcome === "removed") f.store.restrict(id, received, "stopped");
    if (outcome === "removed") db.exec("UPDATE applications SET expires=0");
    db.exec(`CREATE TRIGGER audit.fault BEFORE INSERT ON events WHEN NEW.outcome='${outcome}'
      BEGIN SELECT raise(ABORT,'fault'); END`);
    let reads = 0;
    t.mock.method(f.store.APPLICATIONS, "get", () => { reads++; return png; });
    if (outcome === "changed") assert.throws(() => f.store.erase(id, received));
    else if (outcome === "removed") await assert.rejects(f.app.expire());
    else {
      const response = outcome === "change" ? await f.admin("/" + id + "/review", "") : await f.admin("/" + id + "/image");
      assert.equal(response.status, 503);
      assert.equal((await response.arrayBuffer()).byteLength, 0);
    }
    assert.equal(reads, outcome === "200" ? 1 : 0);
    db.exec("DROP TRIGGER audit.fault");
    assert.equal((await f.admin("")).status, 503);
    assert.equal(db.prepare("SELECT state FROM applications").get().state, "received");
    assert.equal(db.prepare("SELECT count(*) n FROM originals").get().n, 1);
    assert.equal(f.mail.length, 1);
    assert.equal(db.prepare("SELECT generation FROM intake").get().generation, g);
    assert.equal((await f.call("/intake")).status, 503);
    assert.equal((await f.call("/applications", application(g))).status, 503);
    await assert.rejects(f.app.expire());
    assert.equal(f.mail.length, 1);
    if (["change", "200", "changed"].includes(outcome)) await assert.rejects(f.start(false), /reconciliation/);
  });
}

test("reopening needs a private current pair, explicit operator and retention, and exclusive SQLite access", async t => {
  const { openStore } = await import("../server/direct.mjs");
  const { spawnSync } = require("node:child_process");
  const f = await fixture(t);
  const file = path.join(f.config.AUDIT_DIR, "audit.sqlite");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const run = (cmd, input) => spawnSync(process.execPath, ["server/start.mjs", cmd], {
    env: { ...f.config, DATA_DIR: f.dir, NODE_NO_WARNINGS: "1" }, input, encoding: "utf8",
  });
  const { DatabaseSync } = require("node:sqlite");
  for (const filePath of [path.join(f.dir, "intake.sqlite"), file]) {
    const rival = new DatabaseSync(filePath);
    try {
      assert.throws(() => rival.exec("BEGIN EXCLUSIVE"), /locked/);
    } finally {
      rival.close();
    }
  }
  assert.equal(run("check").status, 1);
  f.pin();
  const { id } = await (await f.call("/applications", application(await f.generation()))).json();
  const { received } = f.store.db.prepare("SELECT received FROM applications").get();
  await f.admin("");
  f.store.db.close();
  f.store = null;
  const stale = { ...f.config };
  f.pin();
  for (const key of ["DATA_SHA256", "AUDIT_SHA256", "OPERATOR_ID", "CLI_IP", "AUDIT_DIR", "AUDIT_YEARS"]) {
    assert.throws(() => openStore(f.dir, false, { ...f.config, [key]: undefined }));
    if (key.endsWith("_SHA256")) assert.throws(() => openStore(f.dir, false, { ...f.config, [key]: stale[key] }), /Unconfirmed/);
  }
  assert.throws(() => openStore(f.dir, false, { ...f.config, AUDIT_DIR: f.dir }));
  fs.chmodSync(file, 0o644);
  assert.throws(() => openStore(f.dir, false, f.config), /Private database/);
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file + "-journal", "pending");
  assert.throws(() => openStore(f.dir, false, f.config), /reconciliation/);
  fs.unlinkSync(file + "-journal");
  assert.equal(run("check").status, 0);
  assert.equal(run("check").status, 1);
  f.pin();
  const bad = run("stopped", "invalid");
  assert.equal(bad.status, 1);
  assert.equal(bad.stderr.trim(), "Promotion service unavailable.");
  f.config.AUDIT_YEARS = "2";
  for (const cmd of ["publication", "stopped", "erase"]) {
    f.pin();
    assert.equal(run(cmd, JSON.stringify({ id, received })).status, 0);
  }
  await f.start(false);
  const changes = f.events().filter(e => e.outcome === "changed");
  assert.deepEqual(changes.map(e => e.task), ["publication", "stopped", "erase"]);
  assert.ok(changes.every(e => e.peer === f.config.CLI_IP && e.retain_until >= e.at + 730 * 86400));
  assert.ok(f.events().some(e => e.task === "stopped" && e.outcome === "invalid"));
  f.store.db.close();
  f.store = null;
  f.pin();
  fs.unlinkSync(file);
  assert.throws(() => openStore(f.dir, false, f.config), { code: "ENOENT" });
  assert.throws(() => openStore(f.dir, true, f.config));
  assert.equal(fs.existsSync(file), false);
});

test("an older consistent pair cannot resume after an erase or replay mail against current approval", async t => {
  const { openStore } = await import("../server/direct.mjs");
  const f = await fixture(t);
  const generation = await f.generation();
  const { id } = await (await f.call("/applications", application(generation))).json();
  const { received } = f.store.db.prepare("SELECT received FROM applications").get();
  f.store.db.close();
  f.store = null;
  const paths = [path.join(f.dir, "intake.sqlite"), path.join(f.config.AUDIT_DIR, "audit.sqlite")];
  const old = paths.map(file => fs.readFileSync(file));
  await f.start(false);
  assert.equal(f.store.restrict(id, received, "stopped"), 1);
  assert.equal(f.store.erase(id, received), 1);
  f.store.db.close();
  f.store = null;
  f.pin();
  const current = paths.map(file => fs.readFileSync(file));
  paths.forEach((file, i) => fs.writeFileSync(file, old[i]));
  assert.throws(() => openStore(f.dir, false, f.config), /Unconfirmed/);
  fs.writeFileSync(paths[0], current[0]);
  assert.throws(() => openStore(f.dir, false, f.config), /Unconfirmed/);
  fs.writeFileSync(paths[1], current[1]);
  await f.start(false);
  assert.notEqual(await f.generation(), generation);
  assert.equal((await f.call("/applications", application(generation))).status, 409);
  assert.equal(f.mail.length, 1);
});

for (const first of ["admin", "intake", "submit", "expiry"]) {
  test("a storage fault stays closed after permissions recover, detected by " + first, async t => {
    const f = await fixture(t);
    const g = await f.generation();
    const file = first === "submit" ? path.join(f.dir, "intake.sqlite") : path.join(f.config.AUDIT_DIR, "audit.sqlite");
    let faults = 0;
    f.store.failure.addEventListener("abort", () => faults++);
    fs.chmodSync(file, 0o644);
    const submit = () => f.call("/applications", application(g));
    if (first === "expiry") await assert.rejects(f.app.expire());
    else {
      const res = await (first === "admin" ? f.admin("") : first === "intake" ? f.call("/intake") : submit());
      assert.equal(res.status, 503);
    }
    fs.chmodSync(file, 0o600);
    const check = await f.call("/intake");
    assert.equal(check.status, 503);
    assert.equal(check.headers.get("Access-Control-Allow-Origin"), formOrigin);
    assert.equal((await submit()).status, 503);
    assert.equal((await f.admin("")).status, 503);
    await assert.rejects(f.app.expire());
    assert.equal(faults, 1);
    assert.equal(f.store.db.prepare("SELECT count(*) n FROM applications").get().n, 0);
    assert.equal(f.mail.length, 0);
    await f.start(false);
    assert.equal(await f.generation(), g);
    assert.equal((await submit()).status, 201);
    assert.equal(f.mail.length, 1);
  });
}

for (const stage of ["save", "claim", "send"]) {
  test("late audit fault before " + stage + " prevents a provider request", async t => {
    const f = await fixture(t);
    const g = await f.generation();
    const damage = () => fs.chmodSync(path.join(f.config.AUDIT_DIR, "audit.sqlite"), 0o644);
    if (stage === "send") {
      const prepare = f.store.DB.prepare;
      t.mock.method(f.store.DB, "prepare", sql => {
        if (sql.includes("JOIN notifications n ON n.application=a.id")) damage();
        return prepare(sql);
      });
    } else {
      const save = f.store.APPLICATIONS.save;
      t.mock.method(f.store.APPLICATIONS, "save", (...args) => {
        if (stage === "save") damage();
        const row = save(...args);
        if (stage === "claim") damage();
        return row;
      });
    }
    assert.equal((await f.call("/applications", application(g))).status, 503);
    assert.equal(f.mail.length, 0);
    const rows = f.store.db.prepare("SELECT state FROM notifications").all();
    assert.deepEqual(rows.map(n => n.state), stage === "save" ? [] : [stage === "claim" ? "pending" : "failed"]);
  });
}

for (const failure of ["last record", "during acceptance", "during uncertainty"]) {
  test("a retry keeps the provider outcome on audit failure " + failure, async t => {
    const f = await fixture(t);
    const { db } = f.store;
    globalThis.fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 422 }));
    const { id } = await (await f.call("/applications", application(await f.generation()))).json();
    const retry = () => f.admin("/" + id + "/retry/received", "1");
    assert.equal(db.prepare("SELECT state FROM notifications").get().state, "failed");
    if (failure === "last record") {
      db.exec("CREATE TRIGGER audit.fault BEFORE INSERT ON events WHEN NEW.outcome='204' BEGIN SELECT raise(ABORT,'fault'); END");
    } else {
      const sent = Promise.withResolvers();
      const finish = Promise.withResolvers();
      globalThis.fetch.mock.mockImplementationOnce(() => { sent.resolve(); return finish.promise; });
      const request = retry();
      await sent.promise;
      const file = path.join(f.config.AUDIT_DIR, "audit.sqlite");
      fs.chmodSync(file, 0o644);
      const status = (await f.call("/intake")).status;
      fs.chmodSync(file, 0o600);
      if (failure === "during uncertainty") finish.reject(Error("lost"));
      else finish.resolve(Response.json({ id: "mock" }));
      assert.equal(status, 503);
      assert.equal((await request).status, 503);
    }
    if (failure === "last record") assert.equal((await retry()).status, 503);
    assert.equal((await retry()).status, 503);
    assert.equal((await f.call("/status", proof(db.prepare("SELECT token FROM applications").get().token))).status, 503);
    const row = db.prepare("SELECT state, attempts FROM notifications").get();
    assert.equal(row.state, failure === "during uncertainty" ? "unknown" : "accepted");
    assert.equal(row.attempts, 2);
    assert.equal(globalThis.fetch.mock.callCount(), 2);
    assert.equal(f.events().at(-1).task, "retry-receipt");
    if (failure === "last record") db.exec("DROP TRIGGER audit.fault");
    await assert.rejects(f.start(false), /reconciliation/);
  });
}

test("decision work can succeed with uncertain mail, retries omit the decision", async t => {
  const f = await fixture(t);
  const { id } = await (await f.call("/applications", application(await f.generation()))).json();
  assert.equal((await f.admin("/" + id + "/review", "")).status, 204);
  globalThis.fetch.mock.mockImplementationOnce(async () => { throw Error("lost"); });
  assert.equal((await f.admin("/" + id + "/reject", "synthetic")).status, 204);
  assert.equal(f.store.db.prepare("SELECT state FROM notifications WHERE event='rejected'").get().state, "unknown");
  assert.equal((await f.admin("/" + id + "/retry/rejected", "1")).status, 204);
  const retry = f.events().filter(e => e.task.startsWith("retry"));
  assert.ok(retry.length > 0 && retry.every(e => e.task === "retry-decision"));
  assert.doesNotMatch(JSON.stringify(retry), /reject|synthetic/);
});

test("direct retries consume one displayed count per application and notification", async t => {
  const f = await fixture(t);
  const generation = await f.generation();
  const routes = [];
  for (const title of ["first", "second"]) {
    const { id } = await (await f.call("/applications", application(generation, { title }))).json();
    routes.push("/" + id);
  }
  f.config.PROMOTIONS_ENABLED = "false";
  await f.start(false);
  for (const route of routes) {
    assert.equal((await f.admin(route + "/review", "")).status, 204);
    assert.equal((await f.admin(route + "/reject", "internal")).status, 204);
  }
  f.config.PROMOTIONS_ENABLED = "true";
  await f.start(false);
  const [a, b] = routes;
  const retry = (route, count) => f.admin(route + "/retry/rejected", count);
  const remote = globalThis.fetch.mock;
  const before = remote.callCount();
  remote.mockImplementationOnce(() => new Response(null, { status: 422 }));
  assert.equal((await retry(a, "0")).status, 502);
  assert.equal((await retry(a, "0")).status, 409);
  assert.equal(remote.callCount(), before + 1);
  assert.equal((await retry(a, "")).status, 409);
  assert.equal((await f.admin(a + "/retry/received", "1")).status, 409);
  assert.equal((await retry(b, "1")).status, 409);
  assert.equal((await retry(b, "0")).status, 204);
  assert.equal(remote.callCount(), before + 2);
  remote.mockImplementationOnce(() => { throw Error("lost"); });
  const pair = await Promise.all([retry(a, "1"), retry(a, "1")]);
  assert.deepEqual(pair.map(r => r.status).sort(), [409, 502]);
  await f.start(false);
  assert.equal((await retry(a, "1")).status, 409);
  assert.equal(remote.callCount(), before + 3);
  const entry = await (await f.admin(a)).json();
  assert.equal(entry.reason, "internal");
  assert.deepEqual(entry.mail.find(item => item.event === "rejected"),
    { event: "rejected", state: "unknown", attempts: 2, retry: true });
  assert.equal((await retry(a, "2")).status, 204);
  assert.equal((await retry(a, "3")).status, 409);
  assert.equal(remote.callCount(), before + 4);
});

const rightsPolicy = {
  approved: true, origin, version: "fixture-1", since: "2000-01-01T00:00:00.000Z",
  recipient: "Example", contact: "desk@example.org", retention: "test", copies: "test", reply: "test",
  rights: { basis: "rights", consent: false }, inquiry: { basis: "inquiry", consent: true },
  misdelivery: { basis: "recipient", consent: true }, connection: { basis: "connection", consent: false },
};

let fixtureVersion;
test.before(async () => {
  const { releaseVersion } = await import("../landing/promote/rights/policy.mjs");
  fixtureVersion = await releaseVersion(rightsPolicy);
});

function rightsData(generation, changes) {
  return { id: crypto.randomUUID(), generation, version: fixtureVersion, kind: "열람", scope: "전체",
    sections: ["항목과 내용", "수집 및 이용 목적", "보유 및 이용 기간", "제3자 제공 현황", "동의 사실과 내용"],
    email: "rights@example.org", consent: false, transfer: true, ...changes };
}

test("rights intake needs a separate complete effective release and an exact source", async t => {
  const f = await fixture(t, null, false);
  f.config.RIGHTS_ENABLED = "true";
  assert.equal((await f.call("/rights")).status, 503);
  const { createApp } = await import("../server/direct.mjs");
  for (const invalid of [{ approved: false }, { rights: { basis: "r", consent: true } },
    { connection: { basis: "c", consent: true } }, { version: "" }, { since: "2099-12-31T23:59:59.000Z" },
    { since: "invalid" }, { contact: " " }, { recipient: "" }, { origin: "https://other.example.org" },
    { retention: "" }, { misdelivery: null }, { inquiry: null }, { connection: {} }, { copies: "" }, { reply: "" }]) {
    f.app = await createApp(f.store, f.config, null, { ...rightsPolicy, ...invalid });
    assert.equal((await f.call("/rights")).status, 503);
    assert.equal((await f.call("/rights", "{}")).status, 503);
  }
  f.app = await createApp(f.store, f.config, null, rightsPolicy);
  for (const Origin of ["null", origin, formOrigin + ".example.org"]) {
    const result = await f.call("/rights", undefined, undefined, { Origin });
    assert.equal(result.status, 403);
    assert.equal(result.headers.has("Access-Control-Allow-Origin"), false);
  }
  assert.equal((await f.call("/rights?test")).status, 404);
  const response = await f.call("/rights");
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), formOrigin);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), { generation: f.store.rightsGeneration(), version: fixtureVersion });
  assert.equal((await f.call("/intake")).status, 503);
  assert.equal(f.mail.length, 0);
});

test("rights requests use bounded choices, purpose-specific consent and independent quotas", async t => {
  const f = await fixture(t, notice, true, rightsPolicy);
  assert.equal((await f.call("/rights")).status, 503);
  f.config.RIGHTS_ENABLED = "true";
  const g = f.store.rightsGeneration();
  let ip = 0;
  const post = changes => f.call("/rights", JSON.stringify(rightsData(g, changes)), "198.51.100." + ++ip);
  for (const invalid of [{ kind: "other" }, { scope: "link" }, { consent: true }, { transfer: false }, { id: "x" },
    { email: "test" }, { email: "a@example.org,b@example.org" }, { file: "file" }, { note: "free" },
    { sections: [] }, { sections: ["free"] }, { sections: ["항목과 내용", "항목과 내용"] }, { kind: "삭제" },
    { kind: "오발송 신고", sections: [] }, { kind: "일반 문의", sections: [] }, { transfer: undefined }]) {
    assert.equal((await post(invalid)).status, 400);
  }
  assert.equal((await post({ version: "old" })).status, 409);
  assert.equal((await post({ generation: "bad" })).status, 409);
  assert.equal((await f.call("/rights", "x".repeat(1025))).status, 413);
  assert.equal((await f.call("/rights", new FormData())).status, 415);
  assert.equal((await f.admin("/rights/0")).status, 200);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM rights_requests").get().n, 0);
  for (const kind of ["정정", "삭제", "처리 정지", "동의 철회", "이의 제기", "오발송 신고", "번호 분실", "일반 문의"]) {
    const scope = kind === "동의 철회" ? "홍보 두 동의 모두" : "안내 메일";
    const response = await post({ kind, scope, sections: [], consent: ["오발송 신고", "번호 분실", "일반 문의"].includes(kind) });
    assert.equal(response.status, 204);
    assert.equal(await response.text(), "");
  }
  for (let i = 0; i < 6; i++) {
    assert.equal((await f.call("/rights")).status, i === 5 ? 429 : 200);
    assert.equal((await f.call("/rights", JSON.stringify(rightsData(g)))).status, i >= 3 ? 429 : 204);
  }
  assert.equal((await f.call("/intake")).status, 200);
  assert.equal(f.mail.length, 0);
});

test("rights duplicate, restart, late replay, human audit and separate destruction", async t => {
  const f = await fixture(t, notice, true, rightsPolicy);
  f.config.RIGHTS_ENABLED = "true";
  const g = await f.generation();
  await f.call("/applications", application(g));
  const snapshot = () => f.store.db.prepare("SELECT * FROM applications JOIN notifications ON application=applications.id").all();
  const before = snapshot();
  const request = rightsData(f.store.rightsGeneration(), { email: "test@example.org" });
  const body = JSON.stringify(request);
  const submit = () => f.call("/rights", body);
  const responses = await Promise.all([submit(), submit()]);
  assert.deepEqual(responses.map(r => r.status), [204, 204]);
  assert.equal((await f.call("/rights", JSON.stringify({ ...request, email: "other@example.org" }))).status, 409);
  const first = f.store.db.prepare("SELECT * FROM rights_requests").get();
  assert.equal(first.version, fixtureVersion);
  assert.equal(first.transfer, 1);
  assert.equal(first.consent, 0);
  assert.ok(Math.abs(first.received - Date.now()) < 10000);
  await f.start(false);
  assert.equal((await submit()).status, 204);
  assert.deepEqual(f.store.db.prepare("SELECT * FROM rights_requests").all(), [first]);
  assert.deepEqual(snapshot(), before);
  assert.equal(f.mail.length, 1);
  f.store.db.exec("UPDATE rights_requests SET received=received-40*86400000");
  await f.app.expire();
  f.config.RIGHTS_ENABLED = "false";
  assert.equal((await f.call("/admin/rights/0")).status, 401);
  assert.equal((await f.call("/admin/rights", first.record_key)).status, 401);
  assert.equal((await f.call("/admin/rights/0", undefined, "192.0.2.99")).status, 403);
  const [row] = await (await f.admin("/rights/0")).json();
  assert.equal(row.email, first.email);
  assert.equal(row.received, first.received - 40 * 86400000);
  assert.equal(row.id, undefined);
  assert.equal((await f.admin("/rights", "")).status, 400);
  assert.equal((await f.admin("/rights", row.record_key)).status, 204);
  assert.equal((await f.admin("/rights", row.record_key)).status, 404);
  assert.deepEqual(await (await f.admin("/rights/0")).json(), []);
  assert.deepEqual(snapshot(), before);
  assert.equal(await f.generation(), g);
  const events = f.events().filter(e => e.task.startsWith("rights-"));
  for (const [task, outcome] of [["rights-list", "200"], ["rights-erase", "204"]]) {
    assert.deepEqual(JSON.parse(events.find(e => e.task === task && e.outcome === outcome).targets), [row.record_key]);
  }
  for (const value of [row.email, request.id, request.kind, request.scope, first.sections]) assert.ok(!JSON.stringify(events).includes(value));
  await f.start(false);
  f.config.RIGHTS_ENABLED = "true";
  assert.equal((await submit()).status, 409);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM rights_requests").get().n, 0);
  assert.equal(f.mail.length, 1);
});

test("rights erasure rolls back on audit failure and stops further submissions", async t => {
  const f = await fixture(t, null, false, rightsPolicy);
  f.config.RIGHTS_ENABLED = "true";
  const g = f.store.rightsGeneration();
  const body = JSON.stringify(rightsData(g));
  assert.equal((await f.call("/rights", body)).status, 204);
  const [row] = await (await f.admin("/rights/0")).json();
  f.store.db.exec(`CREATE TEMP TRIGGER fail BEFORE INSERT ON audit.events WHEN NEW.outcome='204'
    BEGIN SELECT raise(ABORT,'offline'); END;`);
  assert.equal((await f.admin("/rights", row.record_key)).status, 503);
  assert.equal(f.store.rightsGeneration(), g);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM rights_requests").get().n, 1);
  assert.equal((await f.admin("/rights/0")).status, 503);
  assert.equal((await f.call("/rights", body)).status, 503);
  assert.equal(f.mail.length, 0);
});

async function rightsScreen(fetch, policy = rightsPolicy) {
  const options = await import("../landing/promote/rights/policy.mjs");
  const directory = path.join(__dirname, "../landing/promote/rights");
  const source = fs.readFileSync(path.join(directory, "form.js"), "utf8").replace(/^import .*;\n/, "");
  const window = new EventTarget();
  const element = () => ({
    children: [], append(...items) { this.children.push(...items); }, add(option) { this.children.push(option.value); },
    focus() { this.focused = true; }, reset() {},
  });
  const elements = { kind: element(), scope: element(), email: element(), japan: element(), use: element() };
  const fieldset = { disabled: true };
  const form = { ...element(), hidden: true, elements, querySelector: () => fieldset, reportValidity: () => true };
  const ids = { rights: form, result: element(), closed: element(), sections: element(), basis: element(),
    terms: element(), reply: element(), "use-label": element() };
  const document = { getElementById: id => ids[id], createElement: element };
  require("node:vm").runInNewContext(source, { ...options, approvedRights: policy, fetch, window, document,
    crypto, AbortSignal, AbortController, Option: function (value) { this.value = value; } });
  elements.scope.value = "전체";
  return { form, ids, window, ...elements, submit: () => form.onsubmit({ preventDefault() {} }) };
}

test("rights choices agree across the screen, API, storage and desk for each approved basis", async t => {
  const common = ["홍보 신청", "상태 조회", "안내 메일", "일본 이전", "미국 이전", "전체"];
  const records = [...common, "본인 처리 기록과 대조값"];
  const own = [...records, "잘못 받은 안내 메일의 내 주소"];
  const choices = {
    "열람": own, "정정": records, "삭제": own, "처리 정지": own,
    "동의 철회": ["홍보 수집·이용만", "홍보 국외 이전만(일본·미국)", "홍보 두 동의 모두",
      "이전 문의·신고 수집·이용", "이전 권리 요청의 일본 이전"],
    "이의 제기": records, "오발송 신고": ["안내 메일"], "번호 분실": common.slice(0, 3), "일반 문의": common,
  };
  for (const inquiry of [true, false]) for (const misdelivery of [true, false]) {
    const policy = { ...rightsPolicy, inquiry: { basis: "question", consent: inquiry },
      misdelivery: { basis: "report", consent: misdelivery } };
    const f = await fixture(t, null, false, policy);
    f.config.RIGHTS_ENABLED = "true";
    let peer = 0;
    const call = body => f.call("/rights", body, "192.0.2." + (1 + Math.floor(peer++ / 4)));
    const { version, generation } = await (await call()).json();
    const expected = [];
    for (const [kind, scopes] of Object.entries(choices)) {
      const consent = kind === "오발송 신고" ? misdelivery : ["번호 분실", "일반 문의"].includes(kind) && inquiry;
      const sections = kind === "열람" ? ["항목과 내용"] : [];
      for (const scope of new Set(Object.values(choices).flat())) {
        const data = rightsData(generation, { kind, scope, consent, sections, version });
        const post = changes => call(JSON.stringify({ ...data, ...changes }));
        if (!scopes.includes(scope)) {
          assert.equal((await post({})).status, 400, kind + scope);
          continue;
        }
        assert.equal((await post({ consent: !consent })).status, 400);
        assert.equal((await post({ transfer: false })).status, 400);
        const calls = [];
        const s = await rightsScreen(async (_, options) => {
          calls.push(options.body);
          const response = await call(options.body);
          if (calls.length === 2) throw Error("lost");
          return response;
        }, policy);
        assert.deepEqual(s.kind.children, Object.keys(choices));
        s.kind.value = kind;
        s.kind.onchange();
        assert.deepEqual(s.scope.children, scopes);
        s.email.value = data.email;
        s.scope.value = scope;
        if (sections.length) s.ids.sections.children[0].children[0].checked = true;
        s.use.checked = s.japan.checked = true;
        s.scope.onchange();
        assert.equal(s.use.checked, false);
        assert.equal(s.japan.checked, false);
        assert.equal(s.use.required, consent);
        assert.equal(s.ids["use-label"].hidden, !consent);
        s.use.checked = consent;
        await s.submit();
        s.japan.checked = true;
        if (consent) {
          s.use.checked = false;
          await s.submit();
          s.use.checked = true;
        }
        assert.equal(calls.length, 0);
        await s.submit();
        const first = f.store.db.prepare("SELECT * FROM rights_requests ORDER BY rowid DESC LIMIT 1").get();
        assert.equal(first.id, JSON.parse(calls[1]).id);
        s.email.value = "other@example.org";
        s.email.oninput();
        s.use.checked = consent;
        s.japan.checked = true;
        await s.submit();
        assert.equal(calls.length, 2);
        s.email.value = data.email;
        s.email.oninput();
        s.use.checked = consent;
        s.japan.checked = true;
        await s.submit();
        assert.equal(s.form.hidden, true);
        assert.deepEqual(calls, [undefined, calls[1], undefined, calls[1]]);
        assert.deepEqual(f.store.db.prepare("SELECT * FROM rights_requests WHERE id=?").get(first.id), first);
        expected.push({ kind, scope, consent: Number(consent), transfer: 1, version, sections: sections.join(", ") });
      }
    }
    const rows = await (await f.admin("/rights/0")).json();
    while (rows.length < expected.length) {
      const next = await (await f.admin("/rights/next", rows.at(-1).record_key)).json();
      assert.ok(next.length);
      rows.push(...next);
    }
    assert.deepEqual(rows.map(({ kind, scope, consent, transfer, version, sections }) =>
      ({ kind, scope, consent, transfer, version, sections })), expected);
    assert.equal(f.mail.length, 0);
    assert.equal(f.store.db.prepare("SELECT count(*) n FROM applications").get().n, 0);
  }
});

test("rights wording drift blocks the body and old withdrawals remain readable without reinterpretation", async t => {
  const f = await fixture(t, null, false, rightsPolicy);
  f.config.RIGHTS_ENABLED = "true";
  const generation = f.store.rightsGeneration();
  const { releaseVersion } = await import("../landing/promote/rights/policy.mjs");
  for (const change of [{ reply: "different" }, { rights: { basis: "changed", consent: false } }]) {
    const policy = { ...rightsPolicy, ...change };
    const calls = [];
    const s = await rightsScreen((_, options) => {
      calls.push(options.body);
      return f.call("/rights", options.body);
    }, policy);
    s.kind.value = "삭제";
    s.kind.onchange();
    s.scope.value = "전체";
    s.japan.checked = true;
    await s.submit();
    assert.deepEqual(calls, [undefined]);
    assert.equal(s.japan.checked, false);
    const version = await releaseVersion(policy);
    assert.equal((await f.call("/rights", JSON.stringify(rightsData(generation, { version })))).status, 409);
  }
  const old = rightsData(generation, { version: rightsPolicy.version, kind: "동의 철회", scope: "일본 이전", sections: [] });
  assert.equal((await f.call("/rights", JSON.stringify(old))).status, 409);
  assert.equal(f.store.receiveRights(old), true);
  await f.start(false);
  const rows = await (await f.admin("/rights/0")).json();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].version, old.version);
  assert.equal(rows[0].scope, old.scope);
});

test("rights form stays local until confirmation and recovers a lost receipt without resending automatically", async t => {
  const f = await fixture(t, null, false, rightsPolicy);
  const { approvedRights } = await import("../landing/promote/rights/policy.mjs");
  assert.equal(approvedRights, null);
  assert.equal((await rightsScreen(assert.fail, approvedRights)).form.hidden, true);
  const html = fs.readFileSync(path.join(__dirname, "../landing/promote/rights/index.html"), "utf8");
  assert.match(html, /connect-src 'none'/);
  assert.doesNotMatch(html, /type="file"|textarea|https?:\/\//);
  f.config.RIGHTS_ENABLED = "true";
  const calls = [];
  const gate = Promise.withResolvers();
  const screen = await rightsScreen(async (url, options) => {
    assert.equal(url, origin + "/rights");
    assert.equal(options.credentials, "omit");
    assert.equal(options.referrerPolicy, "no-referrer");
    calls.push(options.body);
    await gate.promise;
    const response = await f.call("/rights", options.body);
    if (calls.length === 2) throw Error("lost");
    return response;
  });
  screen.kind.value = "오발송 신고";
  screen.scope.value = "안내 메일";
  screen.email.value = "rights@example.org";
  screen.kind.onchange();
  assert.equal(screen.use.required, true);
  screen.japan.checked = true;
  await screen.submit();
  screen.use.checked = true;
  screen.japan.checked = false;
  await screen.submit();
  assert.equal(calls.length, 0);
  screen.japan.checked = true;
  const first = screen.submit();
  await screen.submit();
  assert.equal(calls.length, 1);
  gate.resolve();
  await first;
  assert.match(screen.ids.result.textContent, /접수 여부/);
  assert.equal(calls.length, 2);
  await screen.submit();
  assert.deepEqual(calls, [undefined, calls[1], undefined, calls[1]]);
  assert.equal(screen.form.hidden, true);
  assert.equal(screen.ids.result.focused, true);
  assert.match(screen.ids.result.textContent, /접수했어요/);
  await screen.submit();
  assert.equal(calls.length, 4);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM rights_requests").get().n, 1);
  assert.equal(f.mail.length, 0);
});

test("rights screen cancels a late check, handles a stale version and never sends after refusal", async () => {
  const gate = Promise.withResolvers();
  let calls = 0;
  const screen = await rightsScreen(async (url, options) => {
    assert.equal(options.body, undefined);
    if (++calls === 1) await gate.promise;
    return Response.json({ version: "other", generation: "a".repeat(32) });
  });
  screen.kind.value = "열람";
  screen.kind.onchange();
  screen.japan.checked = true;
  await screen.submit();
  assert.equal(calls, 0);
  const box = screen.ids.sections.children[0].children[0];
  assert.equal(box.focused, true);
  box.checked = true;
  const first = screen.submit();
  screen.window.dispatchEvent(new Event("pagehide"));
  gate.resolve();
  await first;
  await screen.submit();
  assert.equal(calls, 1);
  screen.japan.checked = true;
  await screen.submit();
  assert.match(screen.ids.result.textContent, /보내지 않았어요/);
  assert.equal(screen.japan.checked, false);
  assert.equal(calls, 2);
});

test("rights pages record only the rows shown and stale file pairs cannot revive a request", async t => {
  const f = await fixture(t, null, false, rightsPolicy);
  f.config.RIGHTS_ENABLED = "true";
  const g = f.store.rightsGeneration();
  for (let i = 0; i < 21; i++) {
    const body = JSON.stringify(rightsData(g, { email: "case" + i + "@example.org" }));
    assert.equal((await f.call("/rights", body, "192.0.2." + (i + 1))).status, 204);
  }
  const first = await (await f.admin("/rights/0")).json();
  const next = () => f.admin("/rights/next", first.at(-1).record_key);
  const second = await (await next()).json();
  assert.equal(first.length, 20);
  assert.equal(second.length, 1);
  assert.deepEqual(f.events().filter(row => row.task === "rights-list" && row.outcome === "200")
    .map(row => JSON.parse(row.targets)), [first, second].map(rows => rows.map(row => row.record_key)));
  const data = path.join(f.dir, "intake.sqlite");
  const audit = path.join(f.config.AUDIT_DIR, "audit.sqlite");
  const pair = [data, audit].map(file => fs.readFileSync(file));
  assert.equal((await f.admin("/rights", first[0].record_key)).status, 204);
  assert.deepEqual(await (await next()).json(), second);
  assert.equal((await f.admin("/rights/1")).status, 400);
  assert.equal((await f.admin("/rights", first.at(-1).record_key)).status, 204);
  assert.equal((await next()).status, 409);
  assert.deepEqual((await (await f.admin("/rights/0")).json()).at(-1), second[0]);
  f.store.db.close();
  f.store = null;
  f.pin();
  assert.equal(fs.readFileSync(data).includes(Buffer.from("case0@example.org")), false);
  [data, audit].forEach((file, index) => fs.writeFileSync(file, pair[index]));
  const { openStore } = await import("../server/direct.mjs");
  assert.throws(() => openStore(f.dir, false, f.config), /Unconfirmed database/);
});

test("rights check and post failures distinguish a refusal from an uncertain receipt", async () => {
  for (const failure of ["get", 429, 503, 409]) {
    let calls = 0;
    const screen = await rightsScreen(async () => {
      if (++calls === 1) {
        if (failure === "get") throw Error("offline");
        return Response.json({ version: fixtureVersion, generation: "1".repeat(32) });
      }
      return new Response(null, { status: failure });
    });
    screen.kind.value = "처리 정지";
    screen.scope.value = "전체";
    screen.kind.onchange();
    screen.japan.checked = true;
    await screen.submit();
    assert.equal(calls, failure === "get" ? 1 : 2);
    assert.match(screen.ids.result.textContent, failure === "get" ? /보내지 않았어요/
      : failure === 429 ? /한도/ : /확인/);
  }
});

test("lost rights receipt pins the original selection before any further check", async t => {
  const f = await fixture(t, null, false, rightsPolicy);
  f.config.RIGHTS_ENABLED = "true";
  const calls = [];
  const s = await rightsScreen(async (_, options) => {
    calls.push(options.body);
    const result = await f.call("/rights", options.body);
    if (calls.length === 2) throw Error("lost");
    return result;
  });
  const consent = () => { s.use.checked = s.use.required; s.japan.checked = true; };
  s.scope.value = "안내 메일";
  s.email.value = "fixture@example.org";
  s.kind.value = "오발송 신고";
  s.kind.onchange();
  consent();
  await s.submit();
  assert.match(s.ids.result.textContent, /새 탭.*새로고침/);
  for (const [field, value] of [[s.kind, "삭제"], [s.scope, "전체"], [s.email, "other@example.org"]]) {
    const original = field.value;
    field.value = value;
    s.kind.onchange();
    consent();
    await s.submit();
    assert.equal(calls.length, 2);
    assert.match(s.ids.result.textContent, /바꾼 내용.*문의/);
    field.value = original;
  }
  s.kind.onchange();
  consent();
  await s.submit();
  assert.deepEqual(calls, [undefined, calls[1], undefined, calls[1]]);
  assert.equal(s.form.hidden, true);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM rights_requests").get().n, 1);
  assert.equal(f.mail.length, 0);
});

test("rights uncertainty survives changed sections, failed checks, refusals and generation changes", async () => {
  const posts = [];
  let checks = 0;
  const s = await rightsScreen(async (_, options) => {
    if (options.body) {
      posts.push(options.body);
      return new Response(null, { status: [503, 429, 409][posts.length - 1] });
    }
    if (++checks === 2) throw Error();
    return Response.json({ version: fixtureVersion, generation: (checks === 5 ? "b" : "a").repeat(32) });
  });
  s.kind.value = "열람";
  s.kind.onchange();
  const [a, b] = s.ids.sections.children.map(label => label.children[0]);
  a.checked = s.japan.checked = true;
  await s.submit();
  b.checked = true;
  await s.submit();
  assert.equal(checks, 1);
  b.checked = false;
  for (let i = 0; i < 4; i++) {
    s.japan.checked = true;
    await s.submit();
    assert.match(s.ids.result.textContent, /접수 여부/);
  }
  assert.equal(posts.length, 3);
  assert.equal(new Set(posts).size, 1);
  assert.equal(s.japan.checked, false);
});

test("rights withdrawal or edits while awaiting the check or receipt cannot confirm new content", async () => {
  for (const stage of ["check", "post"]) {
    const gate = Promise.withResolvers();
    const started = Promise.withResolvers();
    const calls = [];
    const s = await rightsScreen(async (_, options) => {
      calls.push(options.body);
      if (stage === (options.body ? "post" : "check")) {
        started.resolve();
        await gate.promise;
      }
      return options.body ? new Response(null, { status: 204 })
        : Response.json({ version: fixtureVersion, generation: "c".repeat(32) });
    });
    s.kind.value = "삭제";
    s.kind.onchange();
    s.japan.checked = true;
    const pending = s.submit();
    await started.promise;
    await s.submit();
    s.japan.checked = false;
    s.form.oninput();
    s.email.value = "another@example.org";
    s.email.oninput();
    gate.resolve();
    await pending;
    assert.equal(s.form.hidden, false);
    assert.match(s.ids.result.textContent, stage === "post" ? /접수 여부/ : /보내지 않았어요/);
    assert.equal(calls.length, stage === "post" ? 2 : 1);
  }
});

test("a definitive first rights refusal releases the request after reconfirmation", async () => {
  for (const status of [400, 409, 413, 415, 429, 507]) {
    const posts = [];
    const s = await rightsScreen(async (_, options) => {
      if (!options.body) return Response.json({ version: fixtureVersion, generation: "a".repeat(32) });
      posts.push(JSON.parse(options.body));
      return new Response(null, { status: posts.length === 1 ? status : 204 });
    });
    s.kind.value = "삭제";
    s.kind.onchange();
    s.japan.checked = true;
    await s.submit();
    assert.match(s.ids.result.textContent, /접수되지 않았어요/);
    assert.equal(s.japan.checked, false);
    s.kind.value = "정정";
    s.kind.onchange();
    s.japan.checked = true;
    await s.submit();
    assert.notEqual(posts[0].id, posts[1].id);
    assert.equal(s.form.hidden, true);
  }
});

test("rights closure or shutdown during a body read prevents the insert", async t => {
  const f = await fixture(t, null, false, rightsPolicy);
  const { listener } = await import("../server/direct.mjs");
  for (const drain of [false, true]) {
    f.config.RIGHTS_ENABLED = "true";
    const body = JSON.stringify(rightsData(f.store.rightsGeneration()));
    let writer;
    const post = f.app.handle(new Request(origin + "/rights", {
      method: "POST", headers: { Origin: formOrigin, "Content-Type": "text/plain" },
      body: new ReadableStream({ start(controller) { writer = controller; } }), duplex: "half",
    }), "192.0.2.11");
    if (drain) await listener(f.app, "10.42.0.2").drain();
    else f.config.RIGHTS_ENABLED = "false";
    writer.enqueue(Buffer.from(body));
    writer.close();
    assert.equal((await post).status, 409);
    assert.equal((await f.call("/rights")).status, 503);
    assert.equal(f.store.db.prepare("SELECT count(*) n FROM rights_requests").get().n, 0);
  }
  f.config.RIGHTS_ENABLED = "false";
  await f.start(false);
  assert.equal((await f.call("/rights")).status, 503);
  assert.equal(f.mail.length, 0);
});

test("rights readiness does not guarantee capacity and a rolled-back full insert is refused", async t => {
  const f = await fixture(t, null, false, rightsPolicy);
  f.config.RIGHTS_ENABLED = "true";
  const db = f.store.db;
  db.exec("PRAGMA main.max_page_count=" + db.prepare("PRAGMA main.page_count").get().page_count);
  for (let i = 0; i < 100; i++) {
    const ip = "198.51.100." + (i + 1);
    const check = await f.call("/rights", undefined, ip);
    assert.equal(check.status, 200);
    const body = JSON.stringify(rightsData((await check.json()).generation));
    const post = await f.call("/rights", body, ip);
    if (post.status === 204) continue;
    assert.equal(post.status, 507);
    assert.equal(db.prepare("SELECT count(*) n FROM rights_requests").get().n, i);
    assert.equal(f.mail.length, 0);
    return;
  }
  assert.fail("expected SQLITE_FULL");
});

test("an edit during a rights check cannot replace the first payload and an unsent check leaves no retry lock", async () => {
  const gate = Promise.withResolvers();
  let calls = 0;
  const s = await rightsScreen(async (_, options) => {
    if (++calls === 1) await gate.promise;
    if (!options.body) return Response.json({ version: fixtureVersion, generation: "a".repeat(32) });
    assert.equal(JSON.parse(options.body).kind, "정정");
    return new Response(null, { status: 204 });
  });
  s.kind.value = "삭제";
  s.kind.onchange();
  s.japan.checked = true;
  const pending = s.submit();
  s.kind.value = "정정";
  s.kind.onchange();
  gate.resolve();
  await pending;
  assert.equal(calls, 1);
  assert.match(s.ids.result.textContent, /보내지 않았어요/);
  s.japan.checked = true;
  await s.submit();
  assert.equal(calls, 3);
  assert.equal(s.form.hidden, true);
});

function offline(t, f) {
  const { DatabaseSync } = require("node:sqlite");
  const scratch = () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "handoff-")));
    t.after(() => fs.rmSync(dir, { recursive: true }));
    return dir;
  };
  const env = { NODE_NO_WARNINGS: "1", DATA_DIR: f.dir, AUDIT_DIR: f.config.AUDIT_DIR, CLI_IP: f.config.CLI_IP,
    OPERATOR_ID: f.config.OPERATOR_ID, AUDIT_YEARS: f.config.AUDIT_YEARS, AUDIT_GENERATION: "0",
    HANDOFF_DIR: scratch(), ARCHIVE_DIR: scratch(), NEXT_AUDIT_DIR: scratch(), ARCHIVE_NEXT: "0" };
  const packet = path.join(env.HANDOFF_DIR, "events.sqlite");
  const archive = path.join(env.ARCHIVE_DIR, "archive.sqlite");
  const digest = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const run = (command, success = true, overrides = {}, input) => {
    const result = require("node:child_process").spawnSync(process.execPath, ["server/retention.mjs", command], {
      env: { ...env, ...overrides }, encoding: "utf8", input: JSON.stringify(input),
    });
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, success ? "" : "Audit reconciliation required.\n", command);
    assert.equal(result.status, success ? 0 : 1);
  };
  function inspect(file, work) {
    const db = new DatabaseSync(file);
    try { return work(db); } finally { db.close(); }
  }
  function close() {
    const rows = f.events();
    env.AUDIT_LAST_SEQ = String(rows.length);
    f.store.db.close();
    f.store = null;
    const { DATA_SHA256, AUDIT_SHA256 } = f.pin();
    Object.assign(env, { DATA_SHA256, AUDIT_SHA256 });
    return rows;
  }
  return { env, run, inspect, close, digest, archive, packet, scratch };
}

test("closed generation preserves only ordered events across receipt and a real first check", async t => {
  const f = await fixture(t, notice, true, rightsPolicy);
  f.config.RIGHTS_ENABLED = "true";
  const g = await f.generation();
  const { id } = await (await f.call("/applications", application(g))).json();
  await f.call("/applications", application(g, { title: "다른 신청" }));
  await f.call("/admin");
  await f.admin("");
  await f.admin("/" + id + "/review", "");
  await f.admin("/" + id + "/reject", "내부 사유");
  const submit = () => f.call("/rights", JSON.stringify(rightsData(f.store.rightsGeneration())));
  assert.equal((await submit()).status, 204);
  const [right] = await (await f.admin("/rights/0")).json();
  assert.equal((await f.admin("/rights", right.record_key)).status, 204);
  assert.equal((await submit()).status, 204);
  await f.start(false);
  const { env, run, inspect, close, digest, archive, packet, scratch } = offline(t, f);
  const rows = close();
  assert.deepEqual(rows.slice(-2).map(r => r.outcome), ["start", "verified"]);
  assert.equal(JSON.parse(rows.find(r => r.task === "list" && r.outcome === "200").targets).length, 2);
  run("export", false, { AUDIT_LAST_SEQ: "2" });
  run("export");
  run("export", false);
  env.HANDOFF_SHA256 = digest(packet);
  assert.deepEqual(inspect(packet, db => db.prepare("SELECT * FROM events ORDER BY seq").all()), rows);
  assert.ok(!fs.readFileSync(packet).includes("test@example.org"));
  run("init-archive");
  run("init-archive", false);
  env.ARCHIVE_SHA256 = digest(archive);
  run("receive", false, { HANDOFF_SHA256: "0".repeat(64) });
  run("receive", false, { ARCHIVE_NEXT: "1" });
  run("receive");
  run("receive", false);
  env.ARCHIVE_SHA256 = digest(archive);
  env.ARCHIVE_NEXT = "1";
  run("receive");
  run("purge");
  assert.equal(digest(archive), env.ARCHIVE_SHA256);
  const stored = inspect(archive, db => db.prepare("SELECT * FROM retained ORDER BY seq").all());
  assert.deepEqual(stored.map(r => ({ ...r })), rows.map(r => ({ generation: 0, ...r })));
  run("next", false);
  const release = { data: env.DATA_SHA256, audit: env.AUDIT_SHA256, generation: 0, last: rows.length,
    received: env.HANDOFF_SHA256, restored: true, authorized: true };
  for (const key of Object.keys(release)) run("next", false, { AUDIT_RELEASE: JSON.stringify({ ...release, [key]: null }) });
  env.AUDIT_RELEASE = JSON.stringify(release);
  run("next");
  run("next", false);
  assert.equal(f.pin().AUDIT_SHA256, env.AUDIT_SHA256);
  assert.equal(f.config.DATA_SHA256, env.DATA_SHA256);
  const next = path.join(env.NEXT_AUDIT_DIR, "audit.sqlite");
  const pair = inspect(next, db => db.prepare("SELECT task,outcome FROM events ORDER BY seq").all());
  assert.deepEqual(pair.map(r => [r.task, r.outcome]), [["check", "start"], ["check", "verified"]]);
  const { openStore } = await import("../server/store.mjs");
  const config = { ...f.config, AUDIT_DIR: env.NEXT_AUDIT_DIR, AUDIT_SHA256: digest(next) };
  assert.throws(() => openStore(f.dir, false, config), /reconciliation/);
  config.AUDIT_GENERATION = "1";
  const reopened = openStore(f.dir, false, config);
  try {
    assert.equal(reopened.db.prepare("SELECT count(*) n FROM rights_requests").get().n, 1);
    assert.equal(reopened.db.prepare("SELECT count(*) n FROM notifications WHERE state='accepted'").get().n, 3);
  } finally { reopened.db.close(); }
  const newer = { AUDIT_DIR: env.NEXT_AUDIT_DIR, AUDIT_SHA256: digest(next), AUDIT_GENERATION: "1",
    AUDIT_LAST_SEQ: "4", HANDOFF_DIR: scratch() };
  run("export", true, newer);
  newer.HANDOFF_SHA256 = digest(path.join(newer.HANDOFF_DIR, "events.sqlite"));
  const empty = { ARCHIVE_DIR: scratch(), ARCHIVE_NEXT: "0", ARCHIVE_SHA256: "" };
  run("init-archive", true, empty);
  empty.ARCHIVE_SHA256 = digest(path.join(empty.ARCHIVE_DIR, "archive.sqlite"));
  run("receive", false, { ...newer, ...empty });
  run("receive", true, newer);
  env.ARCHIVE_NEXT = "2";
  env.ARCHIVE_SHA256 = digest(archive);
  run("receive", false);
  run("receive", true, newer);
  assert.equal(inspect(archive, db => db.prepare("SELECT count(*) n FROM retained").get().n), rows.length + 4);
});

test("resume and export reject malformed histories even with a matching file digest", async t => {
  const f = await fixture(t);
  const { openStore } = await import("../server/store.mjs");
  const { run, close, env, inspect, digest } = offline(t, f);
  const [start] = close();
  const file = path.join(env.AUDIT_DIR, "audit.sqlite");
  const pair = fs.readFileSync(file);
  const a = JSON.stringify(["a".repeat(32)]);
  const b = JSON.stringify(["b".repeat(32)]);
  for (const [task, stages] of [
    ["check", ["verified"]], ["check", ["verified", "start"]], ["check", ["start"]],
    ["check", ["start", "verified", "verified"]], ["init", ["start", "verified"]],
    ["detail", ["start", ["200", a]]], ["detail", ["start", ["target", a], ["200", b]]],
    ["review", ["start", ["target", a], ["204", a]]],
    ["review", ["start", ["change", a], ["target", a], ["204", a]]],
    ["review", ["start", ["target", a], ["change", a], ["change", a], ["204", a]]],
    ["retry-receipt", ["start", ["target", a], ["502", a]]],
    ["rights-erase", ["start", "204"]], ["rights-list", ["start", ["200", JSON.stringify(Array(2).fill("a".repeat(32)))]]],
    ["check", ["start", ["verified", "[]", -1]]], ["check", ["start", ["verified", "[]", 0, 1]]],
    ["check", ["start", ["verified", "[]", 0, 0, 1]]], ["check", ["start", "verified\0extra"]],
  ]) {
    fs.writeFileSync(file, pair);
    inspect(file, db => {
      const op = require("node:crypto").randomUUID();
      stages.forEach((stage, i) => {
        const [outcome, targets = "[]", shift = 0, extension = 0, gap = 0] = Array.isArray(stage) ? stage : [stage];
        db.prepare("INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?)").run(i + 3 + gap, op, start.at + shift,
          start.retain_until + shift + extension, start.actor, start.peer, task, outcome, targets);
      });
    });
    env.AUDIT_LAST_SEQ = String(stages.length + 2);
    env.AUDIT_SHA256 = digest(file);
    run("export", false);
    assert.throws(() => openStore(f.dir, false, f.pin()), /reconciliation/);
    assert.equal(digest(file), env.AUDIT_SHA256);
  }
});

test("offline inspection requires quiescence and reconciled mail, keeps interleaved targets and standalone expiry", async t => {
  const f = await fixture(t);
  const { env, run, close, packet, inspect } = offline(t, f);
  const g = await f.generation();
  const ids = [];
  for (const title of ["one", "two"]) ids.push((await (await f.call("/applications", application(g, { title }))).json()).id);
  let release;
  const pending = f.store.operator(f.config.ADMIN_IP, ["", ids[0]], () => new Promise(resolve => { release = resolve; }));
  await f.admin("/" + ids[1] + "/image");
  release(new Response());
  await pending;
  await f.admin("/" + ids[1] + "/review", "");
  globalThis.fetch.mock.mockImplementationOnce(async () => { throw Error("lost"); });
  await f.admin("/" + ids[1] + "/reject", "synthetic");
  close();
  run("export", false);
  await f.start(false);
  assert.equal((await f.admin("/" + ids[1] + "/retry/rejected", "1")).status, 204);
  f.store.db.exec("UPDATE applications SET expires=0");
  await f.app.expire();
  const rows = close();
  assert.equal(JSON.parse(rows.at(-1).targets).length, 2);
  const file = path.join(env.AUDIT_DIR, "audit.sqlite");
  inspect(file, db => {
    db.exec("BEGIN EXCLUSIVE");
    run("export", false);
    db.exec("ROLLBACK");
  });
  fs.chmodSync(file, 0o644);
  run("export", false);
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file + "-journal", "interrupted");
  run("export", false);
  assert.equal(fs.readFileSync(file + "-journal", "utf8"), "interrupted");
  fs.unlinkSync(file + "-journal");
  run("export");
  assert.deepEqual(inspect(packet, db => db.prepare("SELECT * FROM events ORDER BY seq").all()), rows);
});

test("receiver rolls back a failed insert, preserves interruption evidence and never restores expired rows", async t => {
  const f = await fixture(t);
  const { env, run, inspect, close, archive, packet, digest, scratch } = offline(t, f);
  close();
  run("export");
  env.HANDOFF_SHA256 = digest(packet);
  run("init-archive");
  env.ARCHIVE_SHA256 = digest(archive);
  const preloader = path.join(scratch(), "interrupt.cjs");
  // Interrupt only this isolated child after its first successful SQLite insert.
  fs.writeFileSync(preloader, `
    const { StatementSync } = require("node:sqlite");
    const run = StatementSync.prototype.run;
    StatementSync.prototype.run = function (...args) {
      const result = run.apply(this, args);
      if (process.env.CRASH) process.exit(17);
      throw Error("synthetic write failure");
    };
  `);
  const options = { NODE_OPTIONS: "--require=" + preloader };
  run("receive", false, options);
  assert.equal(digest(archive), env.ARCHIVE_SHA256);
  const crash = require("node:child_process").spawnSync(process.execPath, ["server/retention.mjs", "receive"], {
    env: { ...env, ...options, CRASH: "1" }, encoding: "utf8",
  });
  assert.equal(crash.status, 17);
  assert.equal(crash.stdout + crash.stderr, "");
  const journal = archive + "-journal";
  const evidence = digest(journal);
  run("receive", false);
  assert.equal(digest(journal), evidence);
  // Inspect a recovery copy only, leaving the interrupted pair untouched.
  env.ARCHIVE_DIR = scratch();
  const recovered = path.join(env.ARCHIVE_DIR, "archive.sqlite");
  fs.copyFileSync(archive, recovered);
  fs.copyFileSync(journal, recovered + "-journal");
  inspect(recovered, db => {
    assert.equal(db.prepare("SELECT count(*) n FROM retained").get().n, 0);
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 0);
    db.exec("BEGIN EXCLUSIVE; COMMIT");
  });
  if (fs.existsSync(recovered + "-journal")) {
    // A cold journal is still evidence. Use a fresh synthetic receiver for the next exercise.
    env.ARCHIVE_DIR = scratch();
    delete env.ARCHIVE_SHA256;
    run("init-archive");
  }
  const live = path.join(env.ARCHIVE_DIR, "archive.sqlite");
  env.ARCHIVE_SHA256 = digest(live);
  run("receive");
  env.ARCHIVE_NEXT = "1";
  const original = fs.readFileSync(live);
  for (const sql of ["UPDATE retained SET retain_until=retain_until+1 WHERE seq=2",
    "UPDATE retained SET peer='192.0.2.1' WHERE seq=1", "DELETE FROM retained WHERE seq=1"]) {
    inspect(live, db => db.exec(sql));
    env.ARCHIVE_SHA256 = digest(live);
    run("receive", false);
    assert.equal(digest(live), env.ARCHIVE_SHA256);
    fs.writeFileSync(live, original);
  }
  // Give two synthetic events consecutive deadlines. Only the test child has a fixed clock.
  inspect(live, db => db.exec("UPDATE retained SET retain_until=retain_until+1 WHERE seq=2"));
  const deadline = inspect(live, db => db.prepare("SELECT min(retain_until) AS due FROM retained").get().due);
  fs.writeFileSync(preloader, `
    const { DatabaseSync } = require("node:sqlite");
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      if (sql.startsWith("DELETE")) this.function("unixepoch", () => Number(process.env.CLOCK));
      return exec.call(this, sql);
    };
  `);
  for (const delta of [-1, 0, 1]) {
    env.ARCHIVE_SHA256 = digest(live);
    run("purge", true, { ...options, CLOCK: String(deadline + delta) });
    const remaining = inspect(live, db => db.prepare("SELECT seq FROM retained ORDER BY seq").all()).map(r => r.seq);
    assert.deepEqual(remaining, [1, 2].slice(delta + 1));
    env.ARCHIVE_SHA256 = digest(live);
    run("receive", false);
  }
  assert.equal(inspect(live, db => db.prepare("SELECT count(*) n FROM retained").get().n), 0);
});

async function uncertainCase(t, state) {
  const f = await fixture(t, notice, true, rightsPolicy);
  f.config.RIGHTS_ENABLED = "true";
  const generation = await f.generation();
  const { id } = await (await f.call("/applications", application(generation))).json();
  const { id: other } = await (await f.call("/applications", application(generation, { title: "second" }))).json();
  assert.equal((await f.call("/rights", JSON.stringify(rightsData(f.store.rightsGeneration())))).status, 204);
  assert.equal((await f.admin("/" + id + "/review", "")).status, 204);
  if (state === "unknown") globalThis.fetch.mock.mockImplementationOnce(async () => { throw Error("lost"); });
  else f.store.db.exec(`CREATE TEMP TRIGGER fault BEFORE UPDATE ON notifications
    WHEN NEW.state='accepted' BEGIN SELECT raise(ABORT, 'settlement'); END`);
  assert.equal((await f.admin("/" + id + "/reject", "synthetic")).status, 204);
  const target = f.store.db.prepare("SELECT received,record_key FROM applications JOIN originals USING(id) WHERE id=?").get(id);
  assert.equal(f.store.db.prepare("SELECT state FROM notifications WHERE event='rejected'").get().state, state);
  assert.equal(globalThis.fetch.mock.callCount(), 3);
  const tools = offline(t, f);
  const { env } = tools;
  function approval(action) {
    return { action, data: env.DATA_SHA256, audit: env.AUDIT_SHA256, generation: 0, last: Number(env.AUDIT_LAST_SEQ),
      sending: Number(state === "sending"), unknown: Number(state === "unknown"), cleanShutdown: true, drained: true,
      isolated: true, exclusive: true, reconciled: true, authorized: true };
  }
  return { ...tools, f, generation, id, other, target, approval };
}

for (const state of ["sending", "unknown"]) {
  test("offline handoff preserves " + state + " without settling or retrying", async t => {
    const { f, env, id, run, approval, close, inspect, digest, packet, archive } = await uncertainCase(t, state);
    // Keep the sending lease well away from the boundary during this comparison.
    if (state === "sending") f.store.db.exec("UPDATE notifications SET last_attempt=last_attempt-120000 WHERE state='sending'");
    const before = (await (await f.admin("/" + id)).json()).mail;
    const data = path.join(f.dir, "intake.sqlite");
    const audit = path.join(env.AUDIT_DIR, "audit.sqlite");
    const rows = close();
    const permit = approval("export");
    run("export", false);
    for (const key of Object.keys(permit)) {
      run("export", false, {}, { approval: { ...permit, [key]: null } });
    }
    assert.equal(fs.existsSync(packet), false);
    run("export", true, {}, { approval: permit });
    env.HANDOFF_SHA256 = digest(packet);
    assert.deepEqual(inspect(packet, db => db.prepare("SELECT * FROM events ORDER BY seq").all()), rows);
    run("init-archive");
    env.ARCHIVE_SHA256 = digest(archive);
    run("receive");
    const next = { approval: approval("next") };
    run("next", false, {}, next);
    env.AUDIT_RELEASE = JSON.stringify({ data: env.DATA_SHA256, audit: env.AUDIT_SHA256, generation: 0,
      last: rows.length, received: env.HANDOFF_SHA256, restored: true, authorized: true });
    run("next", false);
    run("next", false, {}, { approval: permit });
    run("next", true, {}, next);
    assert.equal(digest(data), env.DATA_SHA256);
    assert.equal(digest(audit), env.AUDIT_SHA256);
    const { openStore, createApp } = await import("../server/direct.mjs");
    const config = { ...f.config, AUDIT_DIR: env.NEXT_AUDIT_DIR, AUDIT_GENERATION: "1",
      AUDIT_SHA256: digest(path.join(env.NEXT_AUDIT_DIR, "audit.sqlite")) };
    assert.throws(() => openStore(f.dir, false, { ...config, AUDIT_DIR: env.AUDIT_DIR }), /Unconfirmed/);
    f.store = openStore(f.dir, false, config);
    f.app = await createApp(f.store, config, notice, rightsPolicy);
    assert.deepEqual((await (await f.admin("/" + id)).json()).mail, before);
    assert.equal(f.store.db.prepare("SELECT state FROM notifications WHERE event='rejected'").get().state, state);
    assert.equal(globalThis.fetch.mock.callCount(), 3);
  });

  test("purpose end only erases the approved stopped case with " + state, async t => {
    const { f, id, other, target, env, close, run, approval, generation, digest, inspect, packet } = await uncertainCase(t, state);
    const data = path.join(f.dir, "intake.sqlite");
    const audit = path.join(env.AUDIT_DIR, "audit.sqlite");
    const preserved = db => [
      db.prepare("SELECT * FROM applications JOIN originals USING(id) JOIN notifications ON application=id WHERE id=?").all(other),
      db.prepare("SELECT * FROM rights_requests").all(), db.prepare("SELECT * FROM rights_intake").all(),
    ];
    const before = preserved(f.store.db);
    const command = "erase-unsettled";
    const request = () => ({ id, received: target.received, approval: { ...approval(command),
      target: target.record_key, received: target.received, purposeEnded: true,
      evidence: state === "sending" ? "unconfirmed" : "documented" } });
    close();
    run(command, false, {}, request());
    await f.start(false);
    assert.equal(f.store.restrict(id, target.received, "stopped"), 1);
    assert.equal(f.store.erase(id, target.received), 0);
    const second = f.store.db.prepare("SELECT received FROM applications WHERE id=?").get(other);
    assert.equal(f.store.restrict(other, second.received, "stopped"), 1);
    const stopped = preserved(f.store.db);
    assert.deepEqual(stopped.slice(1), before.slice(1));
    close();
    const original = env.DATA_SHA256;
    const stale = request();
    const denied = [
      () => undefined, () => stale, () => ({ ...request(), id: other }),
      () => ({ ...request(), received: target.received + 1 }),
      () => ({ ...request(), approval: { ...request().approval, target: stopped[0][0].record_key } }),
      () => ({ ...request(), id: other, received: second.received,
        approval: { ...request().approval, target: stopped[0][0].record_key, received: second.received } }),
      ...["received", "target", "evidence", "purposeEnded", "drained", "authorized", "audit", "data", "action", "sending", "unknown"]
        .map(key => () => ({ ...request(), approval: { ...request().approval, [key]: null } })),
    ];
    for (const invalid of denied) {
      run(command, false, {}, invalid());
      assert.equal(digest(data), original);
      await f.start(false);
      close();
    }
    const input = request();
    const previous = [fs.readFileSync(data), fs.readFileSync(audit)];
    run(command, true, {}, input);
    run(command, false, {}, input);
    await f.start(false);
    assert.equal(f.store.db.prepare("SELECT count(*) n FROM applications WHERE id=?").get(id).n, 0);
    assert.equal(f.store.db.prepare("SELECT count(*) n FROM originals WHERE id=?").get(id).n, 0);
    assert.equal(f.store.db.prepare("SELECT count(*) n FROM notifications WHERE application=?").get(id).n, 0);
    assert.deepEqual(preserved(f.store.db), stopped);
    assert.notEqual(await f.generation(), generation);
    assert.equal((await f.call("/applications", application(generation))).status, 409);
    assert.equal(globalThis.fetch.mock.callCount(), 3);
    const rows = close();
    const erased = rows.filter(e => e.outcome.startsWith("erased-"));
    assert.equal(erased.length, 1);
    assert.equal(erased[0].outcome, "erased-" + input.approval.evidence);
    assert.equal(erased[0].targets, JSON.stringify([target.record_key]));
    assert.ok(!JSON.stringify(rows).includes(id));
    run("export");
    assert.deepEqual(inspect(packet, db => db.prepare("SELECT * FROM events ORDER BY seq").all()), rows);
    const current = [fs.readFileSync(data), fs.readFileSync(audit)];
    [data, audit].forEach((file, i) => fs.writeFileSync(file, previous[i]));
    run(command, false, {}, input);
    run("export", false);
    [data, audit].forEach((file, i) => fs.writeFileSync(file, current[i]));
    assert.equal(digest(data), env.DATA_SHA256);
    assert.equal(digest(audit), env.AUDIT_SHA256);
  });
}

test("a competing writer or super-journal freezes unsettled work", async t => {
  const { f, env, id, target, run, approval, close, digest, inspect } = await uncertainCase(t, "sending");
  assert.equal(f.store.restrict(id, target.received, "stopped"), 1);
  close();
  const data = path.join(f.dir, "intake.sqlite");
  const audit = path.join(env.AUDIT_DIR, "audit.sqlite");
  const blocked = () => {
    run("export", false, {}, { approval: approval("export") });
    run("erase-unsettled", false, {}, { id, received: target.received, approval: { ...approval("erase-unsettled"),
      target: target.record_key, received: target.received, purposeEnded: true, evidence: "unconfirmed" } });
    assert.equal(digest(data), env.DATA_SHA256);
    assert.equal(digest(audit), env.AUDIT_SHA256);
  };
  for (const file of [data, audit]) {
    inspect(file, db => {
      db.exec("BEGIN EXCLUSIVE");
      blocked();
      db.exec("ROLLBACK");
    });
  }
  const journal = data + "-mjABC12345";
  fs.writeFileSync(journal, "interrupted");
  blocked();
  await assert.rejects(f.start(false), /reconciliation/);
  assert.equal(fs.readFileSync(journal, "utf8"), "interrupted");
});

for (const crash of [false, true]) {
  test("unsettled erasure " + (crash ? "interruption preserves both journals" : "rolls back on audit failure"), async t => {
    const { f, env, id, target, close, run, approval, scratch, inspect, digest } = await uncertainCase(t, "unknown");
    assert.equal(f.store.restrict(id, target.received, "stopped"), 1);
    close();
    const data = path.join(f.dir, "intake.sqlite");
    const audit = path.join(env.AUDIT_DIR, "audit.sqlite");
    const command = "erase-unsettled";
    const input = { id, received: target.received, approval: { ...approval(command), target: target.record_key,
      received: target.received, purposeEnded: true, evidence: "unconfirmed" } };
    const preloader = path.join(scratch(), "fault.cjs");
    fs.writeFileSync(preloader, `
      const { StatementSync } = require("node:sqlite");
      const run = StatementSync.prototype.run;
      StatementSync.prototype.run = function (...args) {
        const result = run.apply(this, args);
        if (args.includes("erased-unconfirmed")) {
          if (process.env.CRASH) process.exit(17);
          throw Error("injected audit fault");
        }
        return result;
      };
    `);
    const fault = { NODE_OPTIONS: "--require=" + preloader };
    if (crash) {
      const result = require("node:child_process").spawnSync(process.execPath, ["server/retention.mjs", command], {
        env: { ...env, ...fault, CRASH: "1" }, input: JSON.stringify(input), encoding: "utf8",
      });
      assert.equal(result.status, 17);
      assert.equal(result.stdout + result.stderr, "");
      const evidence = [data, audit, data + "-journal", audit + "-journal"];
      const hashes = evidence.map(digest);
      run(command, false, {}, input);
      run("export", false);
      await assert.rejects(f.start(false), /reconciliation/);
      assert.deepEqual(evidence.map(digest), hashes);
    } else {
      run(command, false, fault, input);
      assert.equal(digest(data), env.DATA_SHA256);
      const last = inspect(audit, db => db.prepare("SELECT * FROM events ORDER BY seq DESC LIMIT 1").get());
      assert.equal(last.task, command);
      assert.equal(last.outcome, "start");
      env.AUDIT_SHA256 = digest(audit);
      env.AUDIT_LAST_SEQ = String(last.seq);
      run("export", false, {}, { approval: approval("export") });
      run(command, false, {}, { ...input, approval: { ...input.approval, ...approval(command) } });
      await assert.rejects(f.start(false), /reconciliation/);
      assert.equal(digest(audit), env.AUDIT_SHA256);
    }
  });
}

test("handoff rejects equivalent and nested directories before writing, but allows prefix siblings", async t => {
  const f = await fixture(t);
  const { env, run, close, digest, scratch } = offline(t, f);
  close();
  const root = scratch();
  const audit = path.join(root, "records");
  const child = path.join(audit, "out");
  const sibling = path.join(root, "records-next");
  const alias = path.join(root, "alias");
  for (const dir of [audit, child, sibling]) fs.mkdirSync(dir, { mode: 0o700 });
  fs.copyFileSync(path.join(env.AUDIT_DIR, "audit.sqlite"), path.join(audit, "audit.sqlite"));
  fs.symlinkSync(audit, alias);
  const before = fs.readdirSync(root, { recursive: true }).sort();
  function reject(source, destination) {
    run("export", false, { AUDIT_DIR: source, HANDOFF_DIR: destination });
    assert.deepEqual(fs.readdirSync(root, { recursive: true }).sort(), before);
  }
  for (const source of [audit, audit + "/", audit + "///", audit + "/.", child + "/.."]) {
    reject(source, child);
    reject(source, audit + "//.");
    reject(source, audit + "//./out/");
    reject(source, root + "/");
  }
  reject(audit, alias + "/out");
  reject(audit, alias + "/../records-next/../records/out");
  reject(audit, "relative");
  reject(alias + "/", sibling);
  reject(audit, alias + "/../alias/out");
  const alternate = path.join(root, "RECORDS");
  if (fs.existsSync(alternate)) reject(alternate, child);
  fs.chmodSync(sibling, 0o755);
  reject(audit, sibling);
  fs.chmodSync(sibling, 0o700);
  run("export", true, { AUDIT_DIR: audit + "//.", HANDOFF_DIR: sibling + "/" });
  assert.deepEqual(fs.readdirSync(sibling), ["events.sqlite"]);
  assert.equal(digest(path.join(audit, "audit.sqlite")), env.AUDIT_SHA256);
  assert.equal(digest(path.join(f.dir, "intake.sqlite")), env.DATA_SHA256);
});

test("storage, receipt and rotation check both directions of directory containment", async t => {
  const { openStore } = await import("../server/store.mjs");
  const f = await fixture(t);
  const { env, run, close, digest, scratch } = offline(t, f);
  const rows = close();
  const parent = scratch();
  const nested = path.join(parent, "nested");
  fs.mkdirSync(nested, { mode: 0o700 });
  for (const [data, audit] of [[parent + "/", nested], [nested, parent + "//."], [nested, nested + "/"]]) {
    assert.throws(() => openStore(data, true, { ...f.config, AUDIT_DIR: audit }));
    assert.deepEqual(fs.readdirSync(parent), ["nested"]);
    assert.deepEqual(fs.readdirSync(nested), []);
  }

  env.HANDOFF_DIR = nested;
  run("export");
  const packet = path.join(nested, "events.sqlite");
  env.HANDOFF_SHA256 = digest(packet);
  env.ARCHIVE_DIR = parent;
  run("init-archive", false, { ARCHIVE_DIR: parent + "/" });
  assert.deepEqual(fs.readdirSync(parent), ["nested"]);
  run("init-archive", true, { HANDOFF_DIR: undefined });
  const archive = path.join(parent, "archive.sqlite");
  env.ARCHIVE_SHA256 = digest(archive);
  run("receive", false, { ARCHIVE_DIR: parent + "///" });
  run("purge", false, { ARCHIVE_DIR: parent + "/." });
  assert.equal(digest(archive), env.ARCHIVE_SHA256);
  env.ARCHIVE_DIR = scratch();
  run("init-archive", true, { ARCHIVE_SHA256: "" });
  env.ARCHIVE_SHA256 = digest(path.join(env.ARCHIVE_DIR, "archive.sqlite"));
  run("receive");
  env.AUDIT_RELEASE = JSON.stringify({ data: env.DATA_SHA256, audit: env.AUDIT_SHA256, generation: 0,
    last: rows.length, received: env.HANDOFF_SHA256, restored: true, authorized: true });
  run("next", false, { NEXT_AUDIT_DIR: parent + "/." });
  const next = path.join(nested, "next");
  fs.mkdirSync(next, { mode: 0o700 });
  run("next", false, { HANDOFF_DIR: nested + "/", NEXT_AUDIT_DIR: next });
  assert.deepEqual(fs.readdirSync(next), []);
  assert.deepEqual(fs.readdirSync(parent).sort(), ["archive.sqlite", "nested"]);
  assert.deepEqual(fs.readdirSync(nested).sort(), ["events.sqlite", "next"]);
  assert.equal(digest(packet), env.HANDOFF_SHA256);
  run("next");
});

for (const command of ["init-archive", "purge"]) {
  test(`standalone ${command} rejects a link followed by .. before touching either archive`, async t => {
    const f = await fixture(t);
    const { env, run, close, scratch, inspect, digest, packet } = offline(t, f);
    close();
    const root = scratch();
    const mounted = path.join(root, "mounted");
    const target = path.join(mounted, "current-v1");
    const dirs = [path.join(root, "kept"), path.join(mounted, "kept")];
    for (const dir of [mounted, target, ...dirs]) fs.mkdirSync(dir, { mode: 0o700 });
    fs.symlinkSync(target, path.join(root, "current"));
    const ambiguous = root + "/current/../kept";
    assert.equal(path.resolve(ambiguous), dirs[0]);
    assert.equal(fs.realpathSync.native(ambiguous), dirs[1]);
    const files = dirs.map(dir => path.join(dir, "archive.sqlite"));
    const counts = () => files.map(file => inspect(file, db => db.prepare("SELECT count(*) n FROM retained").get().n));
    if (command === "purge") {
      env.ARCHIVE_DIR = dirs[0];
      run("export");
      env.HANDOFF_SHA256 = digest(packet);
      run("init-archive", true, { HANDOFF_DIR: undefined });
      env.ARCHIVE_SHA256 = digest(files[0]);
      run("receive");
      env.ARCHIVE_NEXT = "1";
      inspect(files[0], db => db.exec("UPDATE retained SET retain_until=unixepoch()"));
      fs.copyFileSync(files[0], files[1]);
      env.ARCHIVE_SHA256 = digest(files[0]);
      assert.deepEqual(counts(), [2, 2]);
    }
    const before = fs.readdirSync(root, { recursive: true }).sort();
    run(command, false, { HANDOFF_DIR: undefined, ARCHIVE_DIR: ambiguous });
    assert.deepEqual(fs.readdirSync(root, { recursive: true }).sort(), before);
    if (command === "purge") {
      assert.ok(files.every(file => digest(file) === env.ARCHIVE_SHA256));
      assert.deepEqual(counts(), [2, 2]);
      run("purge", true, { HANDOFF_DIR: undefined, ARCHIVE_DIR: dirs[1] + "/" });
      assert.deepEqual(counts(), [2, 0]);
    }
  });
}

test("a dangling audit link prevents creation of the intake file", async t => {
  const { openStore } = await import("../server/store.mjs");
  const f = await fixture(t);
  const { scratch } = offline(t, f);
  const data = scratch();
  const audit = scratch();
  const link = path.join(audit, "audit.sqlite");
  fs.symlinkSync("missing", link);
  assert.throws(() => openStore(data, true, { ...f.config, AUDIT_DIR: audit }));
  assert.deepEqual(fs.readdirSync(data), []);
  assert.deepEqual(fs.readdirSync(audit), ["audit.sqlite"]);
  assert.equal(fs.readlinkSync(link), "missing");
});
