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
    { url: "http://example.org" }, { url: "https://linkhu.nageunelab.com/promote" },
    { id: "local:invite" }, { url: "https://linkhu.nageunelab.com/promote/?fake" },
    { category: "unknown" }, { end: "2030-02-30" }, { id: "" },
  ]) assert.equal(eligible({ ...item, ...invalid }, first, []), false);
});

test("repeated slashes match the invite only on its own origin", () => {
  for (const path of ["/promote//", "/promote//index.html"]) {
    assert.equal(eligible({ ...item, url: origin + path }, first, []), false);
    const external = { ...item, url: "https://example.org" + path };
    assert.equal(eligible(external, first, []), true);
    assert.equal(external.url, "https://example.org" + path);
  }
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

const confirmation = "1".repeat(32);
const proof = token => token + "." + confirmation;

function application(changes = {}) {
  const data = new FormData();
  const values = {
    generation: testGeneration, confirmation, title: item.title, category: item.category, url: item.url, description: "소개",
    start: today(), end: today(9), email: "a@example.org",
    image: new Blob([Buffer.from(png, "base64")], { type: "image/png" }),
    consent: "yes", transfer: "yes", policy: testPolicy, ...changes,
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
const testGeneration = "1".repeat(32);
const testPolicy = "2000-01-01";

const day = 86400000;
const today = (offset = 0) => new Date(Date.now() + 9 * 3600000 + offset * day).toISOString().slice(0, 10);

test("no public read, other origins, bad files, bad fields or excessive requests", async (t) => {
  const { env } = await fixture(t);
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

const subscribers = new WeakMap();

async function popup(enabled, slides = [], storage = {}, random = 0.99, now = Date.now,
  set = async (data) => Object.assign(storage, data), get = async () => structuredClone(storage)) {
  if (!subscribers.has(storage)) subscribers.set(storage, new Set());
  const listeners = subscribers.get(storage);
  const local = {
    get,
    async remove(keys) { for (const key of keys) delete storage[key]; },
    async set(data) {
      await set(data);
      const changes = Object.fromEntries(Object.keys(data).map((key) => [key, { newValue: data[key] }]));
      for (const listener of listeners) listener(changes, "local");
    },
  };
  const el = () => Object.assign(new EventTarget(), { hidden: true });
  const box = Object.assign(el(), { dataset: { enabled }, matches: () => false });
  const link = Object.assign(el(), {
    replaceChildren(img) { this.firstElementChild = img; },
    setPointerCapture() {},
  });
  const elements = {
    "promotion-invite-template": {
      content: { firstElementChild: { cloneNode: (deep) => ({ localName: "svg", deep }) } },
    },
    "promote-link": { focus() { this.focused = true; } },
    "promotion-status": el(),
    promotion: box, "promotion-link": link, "promotion-dismiss": el(), "promotion-toggle": el(),
  };
  const requests = [];
  const context = {
    module: {}, URL, AbortSignal, Date: class extends Date { static now = now; },
    navigator: {},
    chrome: { storage: { local, onChanged: { addListener: (listener) => listeners.add(listener) } } },
    document: Object.assign(el(), { getElementById: (id) => elements[id] }),
    matchMedia: () => Object.assign(el(), { matches: true }),
    Math: Object.assign(Object.create(Math), { random: () => random }),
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
  return { box, link, requests, elements };
}

test("carousel skips broken images and never follows a swipe as a link click", async () => {
  const slides = ["broken", "first", "second"].map((id) => ({
    ...item, id, title: id, image: id + ".png", url: "https://example.org/" + id,
    start: "2000-01-01", end: "2099-12-31",
  }));
  const { box, link, requests } = await popup("true", slides);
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

const exampleTerms = {
  oracle: "이전 국가 일본. 보유 기간 접수일부터 30일.",
  resend: "이전 국가 시험국. 보유 기간 발송일부터 30일.",
};

const consentLabels = {
  consent: "개인정보 수집과 이용, 승인된 홍보물 공개에 동의합니다. (필수)",
  transfer: "신청 자료와 안내 메일의 국외 이전에 동의합니다. (필수)",
};

const exampleRecovery = "Free 데이터베이스 복구용 사본 최대 7일";

function exampleNotice({ oracle, resend } = exampleTerms, date = testPolicy) {
  return '<p>시행일 <time datetime="' + date + '">' + date + '</time></p>'
    + '<p>수집과 이용 안내. 동의 후 확인 요청부터 일본으로 IP와 경로 전송. 거부와 철회 방법.</p>'
    + '<p>hosting@example.org <span id="oracle-terms">' + oracle + '</span></p>'
    + '<p>support@resend.com <span id="resend-terms">' + resend + '</span></p>'
    + '<table><tbody><tr><td>일본</td><td>' + exampleRecovery + '</td></tr>'
    + '<tr><td>시험국</td><td>발송일부터 30일</td></tr></tbody></table>';
}

function withApproval(source, block) {
  return source.replace('const intakeOrigin = "";', 'const intakeOrigin = "https://intake.example.org";')
    .replace(/^const approvedNotice = .*;$/m, () => "const approvedNotice = " + JSON.stringify(block) + ";");
}

// A release needs an independently reviewed contact. Fixtures never authorize a release.
const approvedHostingContact = "";
function checkNotice(html, policy, source, hostingContact = approvedHostingContact) {
  const open = html.match(/<form data-open="(true|false)"/)[1];
  const date = html.match(/name="policy" value="([^"]*)"/)[1];
  const announcement = policy.split('id="promotion-notice"')[1].split("<h2")[0];
  const agreements = html.split('id="agreements"')[1].split("<button")[0];
  const block = /<section id="application-notice">([\s\S]*?)<\/section>/;
  const content = agreements.match(block)[1].trim();
  assert.match(agreements, /<\/section>\s*<div id="consents" hidden>/);
  const checks = agreements.split('<div id="consents" hidden>')[1].split("</div>")[0].trim();
  const expected = Object.entries(consentLabels).map(([name, label]) =>
    `<label class="check"><input type="checkbox" name="${name}" value="yes" required>${label}</label>`);
  assert.equal(checks.replace(/>\s+</g, "><"), expected.join(""));
  for (const name of Object.keys(consentLabels)) {
    assert.equal(html.split('name="' + name + '"').length, 2);
  }
  assert.equal(html.split('name="policy"').length, 2);
  assert.equal(policy.split('id="promotion-notice"').length, 2);
  const screen = applicationScreen(open, date, content, source);
  for (const page of [announcement, agreements]) {
    for (const provider of [date ? "oracle" : "cloudflare", "resend"]) assert.equal(page.split('id="' + provider + '-terms"').length, 2);
  }
  if (!date && !screen.approvedNotice) {
    assert.equal(open, "false");
    assert.match(announcement, /^>홍보 기능 관련 변경 예고 \(시행일 미정\)<\/h3>/);
    assert.doesNotMatch(announcement + agreements, /data-effective|<table|<time|id="(?:cloudflare|resend)-terms">[^<]/);
    for (const text of [announcement, agreements]) {
      assert.match(text.replace(/\s+/g, " "), /데이터베이스 복구용 사본[^.]*요금제[^.]*최대 30일/);
    }
    assert.equal(screen.button.disabled, true);
    assert.equal(screen.ids.agreements.hidden, true);
    return;
  }
  assert.equal(screen.noticeReady, true);
  assert.equal(content, screen.approvedNotice);
  assert.equal(screen.ids.agreements.hidden, false);
  assert.equal(screen.button.disabled, open !== "true");
  assert.equal(screen.consents.hidden, open !== "true");
  assert.ok(announcement.startsWith(' data-effective="' + date + '">'));
  assert.doesNotMatch(announcement, /시행일\s*(?:미정|미확정)/);
  assert.equal(announcement.match(block)[1].trim(), content);
  for (const page of [announcement, agreements]) {
    assert.equal(page.split('id="application-notice"').length, 2);
    assert.equal(page.split("<table").length, content.split("<table").length);
  }
  assert.ok(hostingContact);
  for (const [provider, contact] of [["oracle", hostingContact], ["resend", "support@resend.com"]]) {
    const marker = 'id="' + provider + '-terms">';
    assert.ok(content.includes(marker));
    const before = content.split(marker)[0];
    assert.equal(before.slice(before.lastIndexOf("<p>")), "<p>" + contact + " <span ");
  }
}

function metadata(generation = testGeneration, policy = testPolicy) {
  return Response.json({ policy, generation }, { headers: { "Cache-Control": "no-store" } });
}

function applicationScreen(open, effective, content, source, fetch, check = () => metadata()) {
  const field = { value: "", setCustomValidity() {}, addEventListener() {} };
  const parts = { fieldset: { disabled: true }, button: { disabled: true }, ".picture img": { removeAttribute() {} } };
  parts["#application-notice:not([hidden]) + #consents"] = { hidden: true };
  const elements = { consent: { checked: true }, transfer: { checked: true }, policy: { value: effective }, image: field, title: { ...field, name: "title" }, url: field, description: field, start: {}, end: {} };
  elements[Symbol.iterator] = function* () { yield* Object.values(elements); };
  const listeners = {};
  const form = {
    dataset: { open }, elements, reset() {},
    querySelector: (key) => parts[key] ?? null,
    addEventListener: (key, fn) => { listeners[key] = fn; },
    reportValidity: () => elements.consent.checked && elements.transfer.checked,
  };
  const ids = { "application-notice": { innerHTML: content } };
  for (const id of ["oracle-terms", "resend-terms"]) {
    ids[id] = { textContent: content.split('id="' + id + '">')[1]?.split("</span>")[0] || "" };
  }
  const review = require("node:vm").runInNewContext(source + "\n({ approvedNotice, noticeReady, consents })", {
    document: { querySelector: () => form, getElementById: (id) => ids[id] ??= { focus() {} } },
    window: { addEventListener: (key, fn) => { listeners[key] = fn; } },
    FormData: class extends FormData {
      constructor() {
        super();
        this.set("image", elements.image.files?.[0] ?? new Blob());
      }
    }, URL, crypto, AbortController, Date, setTimeout, clearTimeout,
    fetch: (url, options) => options.method === "POST" ? fetch(url, options) : check(url, options),
  });
  assert.equal(parts.fieldset.disabled, false);
  return { form, button: parts.button, elements, ids, listeners, ...review };
}

const promoteDir = path.join(__dirname, "../landing/promote");
const formPage = fs.readFileSync(path.join(promoteDir, "index.html"), "utf8");
const privacyPage = fs.readFileSync(path.join(promoteDir, "../privacy/index.html"), "utf8");
const formScript = fs.readFileSync(path.join(promoteDir, "promote.js"), "utf8");

function rejectWrongLabels(html, policy, source, hostingContact) {
  const { consent, transfer } = consentLabels;
  for (const [first, second] of [
    [consent, consent], [transfer, transfer], [transfer, consent],
    ["", transfer], [consent, ""], [" ", transfer], [consent, " "],
  ]) {
    const changed = html.replace(/(name="(consent|transfer)" value="yes" required>)[^<]+/g,
      (_, input, name) => input + (name === "consent" ? first : second));
    assert.throws(() => checkNotice(changed, policy, source, hostingContact), assert.AssertionError);
  }
}

test("check the published notice on both pages even before intake opens", () => {
  assert.match(formPage, /form-action 'none'/);
  assert.match(formPage, /<fieldset disabled>/);
  assert.match(formPage, /id="instructions" hidden>.*비공개 확인번호.*결과 준비.*메일 링크/);
  assert.match(formPage, /<button type="submit" disabled>/);
  checkNotice(formPage, privacyPage, formScript);
  rejectWrongLabels(formPage, privacyPage, formScript);
});

test("the approved explanation and transfer table precede both opt-ins", () => {
  const approved = exampleNotice();
  const source = withApproval(formScript, approved);
  const block = '<section id="application-notice">' + approved + '</section>';
  const form = formPage.replace(/<section id="application-notice">[\s\S]*?<\/section>/, block)
    .replace(/name="policy" value="[^"]*"/, 'name="policy" value="' + testPolicy + '"');
  const policy = '<h3 id="promotion-notice" data-effective="' + testPolicy + '">공지</h3>' + block;
  const { oracle, resend } = exampleTerms;
  assert.throws(() => checkNotice(form, policy, source), assert.AssertionError);
  const fixtureContact = "hosting@example.org";
  const checkExample = (page, terms, script) => checkNotice(page, terms, script, fixtureContact);
  for (const contact of ["other@example.org", "x" + fixtureContact, fixtureContact + ".invalid"]) {
    const other = approved.replace(fixtureContact, contact);
    assert.throws(() => checkExample(form.replace(approved, other), policy.replace(approved, other),
      withApproval(formScript, other)), assert.AssertionError);
  }
  for (const open of ["false", "true"]) {
    const html = form.replace(/data-open="\w+"/, 'data-open="' + open + '"');
    checkExample(html, policy, source);
    rejectWrongLabels(html, policy, source, fixtureContact);
    const differentApproval = withApproval(formScript, approved.replace("7일", "30일"));
    assert.throws(() => checkExample(html, policy, differentApproval), assert.AssertionError);
    for (const changed of [
      approved.replace("7일", "30일"), approved.replace("발송일부터 30일</td>", "발송일부터 7일</td>"),
      approved.replace(/<table>.*<\/table>/, ""), approved.replace(/<p>수집.*?<\/p>/, ""),
      approved.replace("<td>일본</td>", "<td>미정</td>"),
      exampleNotice({ oracle: resend, resend }), exampleNotice({ oracle: resend, resend: oracle }),
    ]) {
      assert.throws(() => checkExample(html.replace(approved, changed), policy, source));
      assert.throws(() => checkExample(html, policy.replace(approved, changed), source));
      assert.throws(() => checkExample(html.replace(approved, changed), policy.replace(approved, changed), source));
    }
    assert.throws(() => checkExample(html, policy.replace(testPolicy, today(1)), source));
    assert.throws(() => checkExample(html, policy.replace("공지", "시행일 미정"), source));
    const misplaced = html.replace(block, "").replace(/(<label class="check">.*?<\/label>)/, "$1" + block);
    assert.throws(() => checkExample(misplaced, policy, source));
    assert.throws(() => checkExample(html.replace('name="consent"', 'checked name="consent"'), policy, source));
  }
});

test("promotion applications only submit after explicit activation", async () => {
  const { oracle, resend } = exampleTerms;
  const reviewed = withApproval(formScript, exampleNotice());
  for (const date of [today(1), "2000-02-31"]) {
    const content = exampleNotice(exampleTerms, date);
    const screen = applicationScreen("true", date, content, withApproval(formScript, content));
    assert.equal(screen.button.disabled, true);
    assert.equal(screen.noticeReady, date !== "2000-02-31");
  }
  for (const content of [
    exampleNotice().replace(/<table>.*<\/table>/, ""),
    exampleNotice().replace("IP", ""),
    exampleNotice().replace("경로", ""),
    exampleNotice().replace("이전 국가 일본", "이전 국가 시험국"),
    exampleNotice().replace(exampleRecovery, " "),
    exampleNotice().replace(exampleRecovery, "미정"),
  ]) {
    assert.equal(applicationScreen("true", testPolicy, content, withApproval(formScript, content)).button.disabled, true);
  }
  for (const invalid of [
    { oracle: resend, resend: oracle },
    { oracle, resend: oracle },
    { oracle: oracle.replace("일본", "미정"), resend },
    { oracle, resend: resend.replace("30일", "미정") },
    { oracle: oracle.replace("30일", "7일"), resend },
    { oracle, resend: resend.replace("30일", "7일") },
  ]) {
    const invalidSource = withApproval(formScript, exampleNotice(invalid));
    assert.equal(applicationScreen("true", testPolicy, exampleNotice(invalid), invalidSource).button.disabled, true);
  }
  for (const [open, effective, terms, enabled] of [
    [undefined, testPolicy, exampleTerms, false], ["false", testPolicy, exampleTerms, false],
    ["true", undefined, exampleTerms, false], ["true", today(1), exampleTerms, false],
    ["true", "2000-02-31", exampleTerms, false], ["true", testPolicy, { oracle, resend: "" }, false],
    ["true", testPolicy, { oracle: resend, resend: oracle }, false],
    ["true", testPolicy, { oracle: oracle.replace("일본", "시험국"), resend }, false],
    ["true", testPolicy, { oracle, resend: resend.replace("30일", "12일") }, false],
    ["true", testPolicy, { oracle, resend: oracle }, false],
    ["true", testPolicy, { oracle: "미정", resend }, false],
    ["true", testPolicy, exampleTerms, true],
  ]) {
    let calls = 0, checks = 0;
    const { button, ids, listeners } = applicationScreen(open, effective, exampleNotice(terms), reviewed, async () => {
      calls++;
      return Response.json({ limit: "email" }, { status: 429 });
    }, () => { checks++; return metadata(); });
    assert.equal(checks, 0);
    assert.equal(button.disabled, !enabled);
    assert.equal(calls, 0);
    let prevented = false;
    await listeners.submit({ preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(calls, Number(enabled));
    assert.equal(checks, Number(enabled));
    if (enabled) {
      assert.match(ids.result.textContent, /24시간/);
      assert.doesNotMatch(ids.result.textContent, /1분/);
      assert.equal(button.textContent, "홍보 신청 보내기");
    }
  }
});

test("lost response preserves the original dates until the user edits the form", async t => {
  const now = Date.parse("2030-01-01T14:59:59Z");
  t.mock.method(Date, "now", () => now);
  const source = withApproval(formScript, exampleNotice());
  const { listeners, elements, ids } = applicationScreen("true", testPolicy, exampleNotice(), source,
    async () => responses.shift());
  const responses = [new Response(null, { status: 503 }), new Response(null, { status: 429 }), Response.json({ id: "a".repeat(64) })];
  const submit = () => listeners.submit({ preventDefault() {} });
  elements.start.value = today();
  await submit();
  Date.now.mock.mockImplementation(() => now + 1000);
  await submit();
  assert.equal(elements.start.min, today(-1));
  assert.match(ids.result.textContent, /1분/);
  listeners.input();
  assert.equal(elements.start.min, today());
  await submit();
  assert.match(ids.result.textContent, /접수 번호 a{12} /);
  assert.match(ids.result.textContent, /다시 신청하지 말고.*문의/);
  assert.match(ids.result.textContent, /검토 결과.*이메일/);
  const contact = "privacy@nageunelab.com";
  const policy = fs.readFileSync(path.join(__dirname, "../landing/privacy/index.html"), "utf8");
  assert.ok(policy.includes('href="mailto:' + contact + '"'));
  assert.ok(ids.result.textContent.includes(contact));
  assert.match(ids.result.textContent, /공개 이슈.*올리지/);
  assert.doesNotMatch(ids.result.textContent, /a{13}|홈페이지 하단|문의·제안|mailto:|https?:/);
});

async function fixture(t, nullablePolicy = false) {
  const { DatabaseSync } = require("node:sqlite");
  const { timingSafeEqual, randomBytes } = require("node:crypto");
  const { default: worker } = await import("../workers/promotions.mjs");
  const db = new DatabaseSync(":memory:");
  const schema = fs.readFileSync(path.join(__dirname, "../workers/promotions.sql"), "utf8");
  db.exec(nullablePolicy ? schema.replace("policy TEXT NOT NULL", "policy TEXT") : schema);
  db.prepare("UPDATE intake SET generation=?").run(testGeneration);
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
    PROMOTIONS_POLICY_DATE: testPolicy,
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

function pngChunk(name, payload) {
  const { crc32 } = require("node:zlib");
  const bytes = Buffer.alloc(12 + payload.length);
  bytes.writeUInt32BE(payload.length);
  bytes.write(name, 4);
  payload.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

function approval(start = today(), end = today(29), image) {
  const { deflateSync } = require("node:zlib");
  const data = new FormData();
  data.set("start", start);
  data.set("end", end);
  data.set("image", new Blob(image ? [image] : [
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", Buffer.from("00000440000001100806000000", "hex")),
    pngChunk("tEXt", Buffer.from("private metadata")),
    pngChunk("IDAT", deflateSync(Buffer.alloc((1088 * 4 + 1) * 272))),
    pngChunk("IEND", Buffer.alloc(0)),
  ], { type: "image/png" }));
  return data;
}

test("require an effective matching policy and review and mail settings before storage", async (t) => {
  const { env, db, originals, mail } = await fixture(t);
  for (const change of [
    { PROMOTIONS_POLICY_DATE: undefined }, { PROMOTIONS_POLICY_DATE: today(1) },
    { PROMOTIONS_POLICY_DATE: "2000-02-31" }, { ADMIN_TOKEN: undefined },
    { RESEND_API_KEY: undefined }, { MAIL_FROM: "" },
  ]) assert.equal((await send(application(), { ...env, ...change })).status, 503);
  const obsolete = application();
  obsolete.delete("policy");
  assert.equal((await send(obsolete, env)).status, 409);
  assert.equal((await send(application({ policy: today(-1) }), env)).status, 409);
  assert.equal(originals.size, 0);
  assert.equal(mail.length, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM applications").get().n, 0);
  env.PROMOTIONS_POLICY_DATE = today();
  assert.equal((await send(application({ policy: today() }), env)).status, 201);
  assert.equal(db.prepare("SELECT policy FROM applications").get().policy, today());
});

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
  assert.ok(!mail[0].text.includes(receipt.id.slice(0, 12)));
  for (const [title, status] of [["two", 201], ["three", 201], ["four", 429]]) {
    const response = await send(application({ title, email: "A@example.org" }), env);
    assert.equal(response.status, status);
    if (status === 429) assert.deepEqual(await response.json(), { limit: "email" });
  }
  assert.equal(mail.length, 3);
  assert.equal(originals.size, 3);
  env.APPLICATIONS.put = async () => { throw new Error(); };
  assert.equal((await send(application({ email: "b@example.org" }), env)).status, 503);
  assert.equal(db.prepare("SELECT count(*) n FROM applications").get().n, 3);
});

test("private detail, source and decisions require bearer, link and code reveal only the matching status", async (t) => {
  const { env, call, mail } = await fixture(t);
  const { id } = await (await send(application(), env)).json();
  const { id: other } = await (await send(application({ email: "b@example.org" }), env)).json();
  const token = mail[0].text.split("#v2.").pop();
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
  assert.deepEqual(await (await call("status", proof(token), null)).json(), { state: "received" });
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
  const result = await (await call("status", proof(token), null)).json();
  assert.equal(result.state, "rejected");
  assert.equal(result.reason, "게시 기준을 충족하지 않았어요.");
  assert.equal(typeof mail[2].subject, "string");
  assert.equal(typeof mail[2].text, "string");
  for (const value of [id.slice(0, 12), confirmation, "<script>", "일정", "반려", "충족"]) {
    assert.ok(!mail[2].subject.includes(value));
    assert.ok(!mail[2].text.includes(value));
  }
  assert.equal((await (await call("status", proof(mail[1].text.split("#v2.").pop()), null)).json()).state, "received");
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
  const retry = () => call(path + "/retry/received", "1");
  assert.deepEqual((await Promise.all([retry(), retry()])).map((r) => r.status).sort(), [204, 409]);
  assert.equal((await retry()).status, 409);
  const attempts = remote.calls.map(({ arguments: [, opts] }) => [opts.headers["Idempotency-Key"], opts.body]);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.match(JSON.parse(attempts[0][1]).text, /접수일부터 최대 30일.*더 일찍/);
  assert.equal((await detail()).mail[0].state, "accepted");
  await call(path + "/review", "");
  remote.mockImplementationOnce(() => new Response(null, { status: 422 }));
  assert.equal((await call(path + "/reject", "일정 중복")).status, 204);
  assert.equal((await detail()).state, "rejected");
  assert.equal((await detail()).mail.find((m) => m.event === "rejected").state, "failed");
  const before = db.prepare("SELECT * FROM notifications WHERE event='rejected'").get();
  env.PROMOTIONS_ENABLED = "false";
  assert.equal((await call(path + "/retry/rejected", "1")).status, 503);
  assert.deepEqual(db.prepare("SELECT * FROM notifications WHERE event='rejected'").get(), before);
  env.PROMOTIONS_ENABLED = "true";
  remote.mockImplementationOnce(() => new Response(null, { status: 502 }));
  assert.equal((await call(path + "/retry/rejected", "1")).status, 502);
  db.exec("UPDATE notifications SET first_attempt=0 WHERE event='rejected'");
  assert.equal((await call(path + "/retry/rejected", "2")).status, 409);
  assert.equal((await detail()).mail.find((m) => m.event === "rejected").retry, false);
  assert.equal(remote.calls.length, 4);
});

test("approval validates split PNG data before publishing the exact retained chunks", async t => {
  const { deflateSync } = require("node:zlib");
  const { env, db, mail, call } = await fixture(t);
  const { id } = await (await send(application(), env)).json();
  const path = "admin/" + id;
  assert.equal((await call(path + "/review", "")).status, 204);
  const approve = bytes => call(path + "/approve", approval(today(), today(), bytes));
  const header = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", Buffer.from("00000444000001110806000000", "hex")),
  ]);
  const end = pngChunk("IEND", Buffer.alloc(0));
  const stride = 1092 * 4 + 1;
  const rows = Buffer.alloc(stride * 273);
  const compressed = deflateSync(rows, { level: 0 });
  // An empty stored block after the zlib header exercises Base64 padding.
  const first = pngChunk("IDAT", Buffer.concat([compressed.subarray(0, 2), Buffer.from([0, 0, 0, 255, 255])]));
  const rest = pngChunk("IDAT", compressed.subarray(2));
  const badFilter = Buffer.from(rows);
  badFilter[272 * stride] = 5;
  const before = db.prepare("SELECT * FROM applications").get();
  const notices = db.prepare("SELECT * FROM notifications").all();
  for (const chunks of [
    [rest, first], [first], [pngChunk("IDAT", deflateSync(badFilter))],
    [pngChunk("IDAT", deflateSync(rows.subarray(1)))],
    [pngChunk("IDAT", deflateSync(Buffer.alloc(rows.length + 1)))],
    [pngChunk("tEXt", Buffer.alloc(210000)), first, rest],
  ]) {
    assert.equal((await approve(Buffer.concat([header, ...chunks, end]))).status, 415);
    assert.deepEqual(db.prepare("SELECT * FROM applications").get(), before);
    assert.deepEqual(db.prepare("SELECT * FROM notifications").all(), notices);
    assert.equal(mail.length, 1);
  }
  const metadata = pngChunk("tEXt", Buffer.from("comment\0private"));
  const expected = Buffer.concat([header, first, rest, end]);
  assert.equal((await approve(Buffer.concat([header, metadata, first, rest, end]))).status, 204);
  const { publication } = db.prepare("SELECT publication FROM applications").get();
  assert.ok(publication === expected.toString("base64"));
  assert.equal(mail.length, 2);
});

test("approval serves a public projection to the real popup, withdrawal removes list and image", async (t) => {
  const { call, env, mail } = await fixture(t);
  const { id } = await (await send(application(), env)).json();
  const token = mail[0].text.split("#v2.").pop();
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
  assert.ok(!mail[1].text.includes(today(29)));
  assert.doesNotMatch(mail[1].text + mail[1].subject, /승인|노출|철회/);
  assert.deepEqual(await (await feed()).json(), []);
  assert.equal((await (await call("status", proof(token), null)).json()).state, "approved");
  assert.equal((await (await call(path)).json()).state, "approved");
  env.PUBLIC_FEED_ENABLED = "true";
  const response = await feed();
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
  const [entry] = await response.json();
  assert.deepEqual(Object.keys(entry).sort(), Object.keys(item).sort());
  assert.notEqual(entry.id, id);
  assert.equal((await call("status", entry.id, null)).status, 404);
  const image = "promotions/" + entry.image;
  env.PUBLIC_FEED_ENABLED = "false";
  assert.equal((await call(image)).status, 404);
  env.PUBLIC_FEED_ENABLED = "true";
  const bytes = Buffer.from(await (await call(image, undefined, null, null)).arrayBuffer());
  assert.ok(!bytes.includes("private metadata"));
  assert.notEqual(bytes.toString("base64"), png);
  const status = await (await call("status", proof(token), null)).json();
  assert.equal(status.state, "live");
  assert.equal(status.end, today(29));

  const el = () => Object.assign(new EventTarget(), { hidden: true });
  const box = Object.assign(el(), { dataset: { enabled: "true" } });
  const link = Object.assign(el(), { replaceChildren(img) { this.img = img; } });
  const requests = [];
  const context = {
    module: {}, URL, AbortSignal, clearTimeout() {}, setTimeout() {},
    Math: Object.assign(Object.create(Math), { random: () => 0.99 }),
    chrome: { storage: { local: { getKeys: async () => [] }, onChanged: { addListener() {} } } },
    document: Object.assign(el(), { getElementById: (key) => key === "promotion-link" ? link : key === "promotion" ? box : el() }),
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
  assert.equal((await call(path + "/retry/approved", "1")).status, 409);
  assert.equal((await (await call("status", proof(token), null)).json()).state, "withdrawn");
});

test("KST reservation, automatic expiry and scheduled cleanup protect every view", async (t) => {
  const { env, call, worker, db, mail } = await fixture(t);
  env.PUBLIC_FEED_ENABLED = "true";
  const now = Date.parse("2030-01-01T14:59:59Z");
  t.mock.method(Date, "now", () => now);
  const { id } = await (await send(application(), env)).json();
  const path = "admin/" + id;
  await call(path + "/review", "");
  assert.equal((await call(path + "/approve", approval(today(1), today(1)))).status, 204);
  const token = mail[0].text.split("#v2.").pop();
  const status = () => call("status", proof(token), null).then((r) => r.json());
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
  assert.equal((await call("status", proof(token))).status, 404);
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
  assert.equal((await call(path + "/retry/received", "1")).status, 409);
  db.exec("UPDATE notifications SET last_attempt=last_attempt-61000");
  const entry = await (await call(path)).json();
  assert.equal(entry.mail[0].state, "unknown");
  assert.ok(entry.mail[0].retry);
  assert.equal((await call(path + "/retry/received", "1")).status, 204);
  assert.deepEqual(mail[0], mail[1]);
  assert.equal((await call(path + "/retry/received", "2")).status, 409);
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
    if (page === "admin") {
      assert.match(html, /반려 사유는 내부 기록용.*공통 안내/);
      assert.match(html, /메일에는 결정과 사유를 넣지 않아요/);
      assert.doesNotMatch(html + script, /그대로 전달|신청자에게 승인 메일/);
    }
    if (page === "status") assert.match(script, /history\.replaceState[\s\S]*fetch\(new URL\("\/status", statusOrigin\)/);
  }
  const policy = fs.readFileSync(path.join(__dirname, "../landing/privacy/index.html"), "utf8");
  assert.match(policy, /Resend/);
  assert.match(policy, /id="promotion-notice"/);
  const applicationPage = fs.readFileSync(path.join(__dirname, "../landing/promote/index.html"), "utf8");
  for (const item of ["sar@cloudflare.com", "support@resend.com", "발송일부터", "접수 후 30일", "동의 철회"]) {
    assert.ok(policy.includes(item));
    assert.ok(applicationPage.includes(item));
  }
  for (const text of [policy.split('id="promotion-notice"')[1].split('<h2')[0], applicationPage.split('id="agreements"')[1].split('name="transfer"')[0]]) {
    const copy = text.replace(/\s+/g, " ");
    assert.match(copy, /접수 후 30일[^.]*LinKHU의 발송 이력[^.]*삭제/);
    assert.match(copy, /Resend[^.]*메일과 로그[^.]*각 발송일부터 30일[^.]*백업은 7일/);
  }
});

test("invite uses one accessible inline image and popup theme tokens", () => {
  const html = fs.readFileSync(path.join(__dirname, "../src/popup.html"), "utf8");
  const css = fs.readFileSync(path.join(__dirname, "../src/popup.css"), "utf8");
  const template = html.match(/<template id="promotion-invite-template">([\s\S]*?)<\/template>/)[1];
  assert.equal(template.match(/<svg\b/g).length, 1);
  assert.match(template, /viewBox="0 0 272 68" role="img"\s+aria-labelledby="invite-heading invite-caption"/);
  assert.match(template, /id="invite-heading"[^>]*>홍보 신청 안내</);
  assert.match(template, /id="invite-caption"[^>]*>동아리, 행사, 직접 만든 서비스까지</);
  assert.doesNotMatch(template, /style=|#[0-9a-f]{3,8}\b|<image\b|<script\b/i);
  assert.match(css, /\.promotion-invite\s*\{[^}]*background: var\(--color-primary-soft\)/);
  assert.match(css, /#invite-heading\s*\{[^}]*var\(--color-primary\)[^}]*var\(--text-heading\)/);
  assert.match(css, /#invite-caption\s*\{[^}]*var\(--color-text-muted\)[^}]*var\(--text-caption\)/);
  assert.match(css, /\.grid-container\s*\{[^}]*max-height: 294px/);
});

test("default popup keeps the application link but never starts either banner feed", async () => {
  const html = fs.readFileSync(path.join(__dirname, "../src/popup.html"), "utf8");
  const dismiss = html.match(/<button id="promotion-dismiss"[^>]*>×<\/button>/)[0];
  assert.match(dismiss, /aria-label="오늘 하루 안 보기"/);
  assert.match(dismiss, /title="오늘 하루 안 보기"/);
  assert.match(html, /id="promotion" data-enabled="false"[^>]* hidden/);
  assert.match(html, /id="promote-link" href="https:\/\/linkhu\.nageunelab\.com\/promote\/"/);
  for (const enabled of [undefined, "false"]) {
    const storage = {};
    const { box, link, requests, elements } = await popup(enabled, [], storage);
    assert.equal(box.hidden, false);
    assert.equal(elements["promotion-toggle"].hidden, true);
    assert.equal(link.href, origin + "/promote/");
    assert.deepEqual(link.firstElementChild, { localName: "svg", deep: true });
    assert.deepEqual(requests, []);
    elements["promotion-dismiss"].dispatchEvent(new Event("click"));
    await new Promise(setImmediate);
    assert.equal(elements["promote-link"].focused, true);
    assert.equal(box.hidden, true);
    const reopened = await popup(enabled, [], storage);
    assert.equal(reopened.box.hidden, true);
    assert.deepEqual(reopened.requests, []);
  }
});

test("invite shares the shuffle and dismissals stay independent", async () => {
  const slides = [{ ...item, start: today(), end: today(2) }];
  const invite = origin + "/promote/";
  for (const random of [0, 0.99]) {
    const storage = {};
    const { link, elements } = await popup("true", slides, storage, random);
    const [first, second] = random ? [item.url, invite] : [invite, item.url];
    assert.equal(link.href, first);
    for (const url of [second, first]) {
      link.dispatchEvent(Object.assign(new Event("keydown"), { key: "ArrowRight" }));
      await new Promise(setImmediate);
      assert.equal(link.href, url);
    }
    elements["promotion-dismiss"].dispatchEvent(new Event("click"));
    await new Promise(setImmediate);
    assert.equal(link.href, second);
    const reopened = await popup("true", slides, storage);
    assert.equal(reopened.link.href, second);
    reopened.elements["promotion-dismiss"].dispatchEvent(new Event("click"));
    await new Promise(setImmediate);
    assert.equal((await popup("true", slides, storage)).box.hidden, true);
  }
});

test("dismissals end at KST midnight and undated records never hide banners", async () => {
  const slide = { ...item, start: "2029-12-31" };
  const storage = {
    userOrder: ["saved"],
    dismissedPromotions: [{ id: "local:invite" }, { id: slide.id, end: slide.end }],
  };
  let time = first - 1;
  const open = (slides = [slide]) => popup("true", slides, storage, 0.99, () => time);
  const updated = await open();
  assert.equal(updated.link.href, slide.url);
  await closeBanner(updated);
  assert.equal(updated.link.href, origin + "/promote/");
  await closeBanner(await open());
  assert.equal((await open()).box.hidden, true);
  time = first;
  assert.equal((await open()).link.href, slide.url);
  assert.equal((await open([])).link.href, origin + "/promote/");
  assert.equal((await open([{ ...slide, end: "2029-12-31" }])).link.href, origin + "/promote/");
  assert.deepEqual(storage.userOrder, ["saved"]);
});

test("a popup left open across midnight uses the click date", async () => {
  let time = first - 1;
  const storage = {};
  const open = () => popup("false", [], storage, 0.99, () => time);
  const { elements } = await open();
  time = first;
  elements["promotion-dismiss"].dispatchEvent(new Event("click"));
  await new Promise(setImmediate);
  assert.equal((await open()).box.hidden, true);
  time += 86400000 - 1;
  assert.equal((await open()).box.hidden, true);
  time += 1;
  assert.equal((await open()).box.hidden, false);
});

async function closeBanner({ elements }) {
  elements["promotion-dismiss"].dispatchEvent(new Event("click"));
  await new Promise(setImmediate);
}

test("an open popup reconsiders yesterday's banners without retrying broken or expired ones", async () => {
  const slide = { ...item, start: "2029-12-31" };
  const slides = [
    { ...slide, id: "broken", image: "broken.png" },
    { ...slide, id: "expired", end: "2029-12-31", url: "https://expired.example/" },
    slide,
  ];
  let time = first - 1;
  const storage = { "dismissedPromotion:2029-12-31:club-1": true, "dismissedPromotion:2029-12-31:expired": true };
  const view = await popup("true", slides, storage, 0.99, () => time);
  assert.equal(view.link.href, origin + "/promote/");
  time = first;
  await closeBanner(view);
  assert.equal(view.box.hidden, false);
  assert.equal(view.link.href, slide.url);
  assert.equal(view.requests.filter((url) => url.endsWith("broken.png")).length, 1);
  assert.equal((await popup("true", slides, storage, 0.99, () => time)).link.href, slide.url);
});

test("moving after midnight restores the invitation dismissed in the same popup", async () => {
  let time = first - 1;
  const view = await popup("true", [{ ...item, start: "2029-12-31" }], {}, 0, () => time);
  await closeBanner(view);
  assert.equal(view.link.href, item.url);
  time = first;
  view.link.dispatchEvent(Object.assign(new Event("keydown"), { key: "ArrowRight" }));
  await new Promise(setImmediate);
  assert.equal(view.link.href, origin + "/promote/");
});

test("click hands off storage synchronously without locks or a second read", async () => {
  const writes = [];
  let reads = 0;
  const view = await popup("false", [], {}, 0, () => first,
    (data) => writes.push(data), () => ++reads === 1 ? {} : new Promise(() => {}));
  view.elements["promotion-dismiss"].dispatchEvent(new Event("click"));
  assert.equal(writes.length, 1);
  assert.deepEqual(Object.keys(writes[0]), ["dismissedPromotion:2030-01-01:local:invite"]);
  assert.equal(reads, 1);
});

test("an already opened popup observes a delayed write even during initial read", async () => {
  const storage = {};
  let finish, release;
  const a = await popup("false", [], storage, 0, () => first, (data) => new Promise((resolve) => {
    finish = () => resolve(Object.assign(storage, data));
  }));
  await closeBanner(a);
  const b = await popup("false", [], storage, 0, () => first);
  assert.equal(b.box.hidden, false);
  const c = popup("false", [], storage, 0, () => first, undefined,
    () => new Promise((resolve) => { release = () => resolve({}); }));
  finish();
  await new Promise(setImmediate);
  assert.equal(b.box.hidden, true);
  release();
  assert.equal((await c).box.hidden, true);
});

test("yesterday's popup observes another popup dismissing the same banner today", async () => {
  const storage = {};
  let time = first - 1;
  const open = () => popup("true", [{ ...item, start: "2029-12-31" }], storage, 0.99, () => time);
  await closeBanner(await open());
  const old = await open();
  assert.equal(old.link.href, origin + "/promote/");
  time = first;
  await closeBanner(await open());
  await closeBanner(old);
  assert.equal(old.box.hidden, true);
  assert.equal((await open()).box.hidden, true);
});

test("late writes from yesterday and stale cleanup cannot remove today's record", async () => {
  const storage = { userOrder: ["saved"], dismissedPromotions: [{ id: "local:invite" }] };
  let finish;
  const old = await popup("false", [], storage, 0, () => first - 1, (data) => new Promise((resolve) => {
    finish = () => resolve(Object.assign(storage, data));
  }));
  await closeBanner(old);
  const open = () => popup("false", [], storage, 0, () => first);
  await closeBanner(await open());
  finish();
  await new Promise(setImmediate);
  assert.equal((await open()).box.hidden, true);
  assert.deepEqual(Object.keys(storage).sort(), ["dismissedPromotion:2030-01-01:local:invite", "userOrder"]);
});

test("a successful retry saves both dismissals and clears the previous warning", async () => {
  const storage = {};
  let fail = true;
  const view = await popup("true", [item], storage, 0.99, () => first, async (data) => {
    if (fail) throw Error("storage unavailable");
    Object.assign(storage, data);
  });
  await closeBanner(view);
  const status = view.elements["promotion-status"];
  assert.match(status.textContent, /저장하지 못해/);
  fail = false;
  await closeBanner(view);
  assert.equal(status.textContent, "");
  assert.equal((await popup("true", [item], storage, 0.99, () => first)).box.hidden, true);
});

for (const separate of [false, true]) {
  test("delayed writes preserve both dismissals in " + (separate ? "two popups" : "one popup"), async () => {
    const storage = {};
    const pending = [];
    const write = (data) => new Promise((resolve) => {
      pending.push(() => resolve(Object.assign(storage, data)));
    });
    const open = (random) => popup("true", [item], storage, random, () => first, write);
    const a = await open(0.99);
    const b = separate ? await open(0) : a;
    await closeBanner(a);
    assert.equal(b.link.href, origin + "/promote/");
    await closeBanner(b);
    for (let i = 0; i < 2; i++) {
      pending.pop()();
      await new Promise(setImmediate);
    }
    assert.equal((await open(0.99)).box.hidden, true);
  });
}

test("failed dismissal write keeps the footer focused and warns until reopen", async () => {
  const storage = Object.freeze({});
  const { box, elements } = await popup("false", [], storage);
  elements["promotion-dismiss"].dispatchEvent(new Event("click"));
  await new Promise(setImmediate);
  assert.equal(box.hidden, true);
  assert.equal(elements["promote-link"].focused, true);
  assert.match(elements["promotion-status"].textContent, /저장하지 못해/);
  assert.equal((await popup("false", [], storage)).box.hidden, false);
});

test("external entries cannot impersonate the invite or displace it with a broken image", async () => {
  const slides = [
    { ...item, id: "local:invite" }, { ...item, url: origin + "/promote/" },
    { ...item, image: "broken.png" },
  ].map((entry) => ({ ...entry, start: today(), end: today(1) }));
  const { link, requests } = await popup("true", slides);
  assert.equal(link.href, origin + "/promote/");
  assert.equal(requests.length, 3);
  assert.ok(requests.at(-1).endsWith("broken.png"));
});

test("disabled or incomplete mail settings consume no attempts and allow recovery a day later", async (t) => {
  const { env, db, call, remote } = await fixture(t);
  const { MAIL_FROM, RESEND_API_KEY } = env;
  // The provider configuration can disappear after the application has been committed.
  const put = env.APPLICATIONS.put;
  env.APPLICATIONS.put = (...args) => { delete env.RESEND_API_KEY; return put(...args); };
  const { id } = await (await send(application(), env)).json();
  const path = "admin/" + id;
  const retry = (event) => call(path + "/retry/" + event, "0");
  assert.equal((await retry("received")).status, 503);
  env.RESEND_API_KEY = RESEND_API_KEY;
  env.PROMOTIONS_ENABLED = "false";
  await call(path + "/review", "");
  assert.equal((await call(path + "/approve", approval())).status, 204);
  assert.equal((await retry("approved")).status, 503);
  env.PROMOTIONS_ENABLED = "true";
  env.MAIL_FROM = "LinKHU <test@example.org>";
  assert.equal((await retry("approved")).status, 503);
  assert.equal(remote.callCount(), 0);
  const rows = db.prepare("SELECT * FROM notifications").all();
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.state, "failed");
    assert.equal(row.attempts, 0);
    assert.equal(row.first_attempt, null);
    assert.equal(row.last_attempt, null);
  }
  const recovered = Date.now() + day;
  t.mock.method(Date, "now", () => recovered);
  env.MAIL_FROM = MAIL_FROM;
  for (const event of ["received", "approved"]) {
    assert.equal((await retry(event)).status, 204);
    assert.equal((await retry(event)).status, 409);
  }
  assert.equal(remote.callCount(), 2);
  for (const row of db.prepare("SELECT * FROM notifications").all()) {
    assert.equal(row.attempts, 1);
    assert.equal(row.first_attempt, recovered);
    assert.equal(row.state, "accepted");
  }
});

test("withdrawal rechecks the KST day in SQL when the worker still sees the previous day", async (t) => {
  const { env, db, call, mail } = await fixture(t);
  env.PUBLIC_FEED_ENABLED = "true";
  const previous = Date.now() - day;
  t.mock.method(Date, "now", () => previous);
  const { id } = await (await send(application(), env)).json();
  const path = "admin/" + id;
  await call(path + "/review", "");
  assert.equal((await call(path + "/approve", approval(today(), today()))).status, 204);
  assert.equal((await (await call(path)).json()).state, "live");
  assert.equal((await call(path + "/withdraw", "")).status, 409);
  assert.equal(db.prepare("SELECT state FROM applications").get().state, "approved");
  assert.equal(mail.length, 2);
});

function pageScript(page) {
  return fs.readFileSync(path.join(__dirname, "../landing/promote", page, page + ".js"), "utf8")
    .replace(/^import .*;\n/, "");
}

test("last KST date blocks approval after decoding and preserves rejection, future starts limit the end", async () => {
  const button = {};
  const start = {};
  const end = {};
  const elements = {
    approve: { elements: { start, end }, querySelector: () => button, querySelectorAll: () => [], reset() {} },
    reject: { elements: { reason: { setCustomValidity() {} } }, reset() {} },
    original: { naturalWidth: 1088, naturalHeight: 272, removeAttribute() {}, async decode() {} },
    filter: { add() {} },
  };
  const get = (id) => elements[id] ??= { replaceChildren() {}, append() {} };
  const context = {
    states: {}, get, URL,
    document: { documentElement: { hasAttribute: () => true }, createElement: () => ({}) }, window: new EventTarget(),
    confirm() { assert.fail("approval must not be submitted"); },
  };
  require("node:vm").runInNewContext(pageScript("admin"), context);
  const entry = { id: "entry", state: "reviewing", start: today(4), end: today(5), expires: Date.now() + 30 * day, mail: [] };
  const request = async (path) => path.endsWith("/image") ? new Blob(["image"], { type: "image/png" }) : entry;
  await context.openEntry("entry", request, () => {});
  assert.equal(end.min, today(4));
  assert.equal(button.disabled, false);
  end.max = today(-1);
  elements.approve.onsubmit({ preventDefault() {} });
  assert.equal(elements.expired.hidden, false);
  assert.equal(button.disabled, true);
  entry.expires = Date.parse(today() + "T23:59:59+09:00");
  await context.openEntry("entry", request, () => {});
  assert.equal(elements.expired.hidden, false);
  assert.equal(elements.approve.hidden, true);
  assert.equal(button.disabled, true);
  assert.equal(elements.reject.hidden, false);
  elements.approve.onsubmit({ preventDefault() {} });
});

const lookupOrigin = "https://intake.example.org";
const fragment = "#v2." + "a".repeat(64);

function statusScreen(fetch, open = true, hash = fragment) {
  const fields = {
    detail: { hidden: true }, description: {},
    notice: { textContent: "", focus() { this.focused = true; } }, state: { focus() { this.focused = true; } },
    lookup: { hidden: true }, verification: { hidden: true }, duration: { hidden: true },
    code: { value: "", reportValidity() { return /^[a-f0-9]{32}$/.test(this.value); } },
  };
  const window = new EventTarget();
  const location = { hash, pathname: "/promote/status/", get href() { return this.pathname + this.hash; } };
  let path;
  const source = pageScript("status");
  require("node:vm").runInNewContext(open ? source.replace('const statusOrigin = "";', 'const statusOrigin = "' + lookupOrigin + '";') : source, {
    window, get: id => fields[id] ??= {}, states: { live: "게시 중", ended: "승인 기간 종료" },
    location, history: { replaceState(_, unused, value) { path = value; location.hash = ""; } },
    URL, AbortSignal, AbortController, fetch,
  });
  assert.equal(path, "/promote/status/");
  assert.equal(location.hash, "");
  function navigate(next, pop = true) {
    location.hash = next;
    if (pop) window.dispatchEvent(new Event("popstate"));
    window.onhashchange();
    assert.equal(location.hash, "");
  }
  return { fields, window, navigate };
}

test("only an enabled static page with a new link, code and user action can contact the server", async () => {
  const html = fs.readFileSync(path.join(promoteDir, "status/index.html"), "utf8");
  assert.doesNotMatch(html, /data-direct|일본|(?:src|href)="https?:/);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /<button id="lookup"[^>]* hidden>/);
  assert.match(html, /<label id="verification" hidden>/);
  assert.match(html, /<p id="duration" hidden>접수일부터 최대 30일간.*더 일찍 종료/);
  assert.match(html, /안내 메일의 전용 링크와.*비공개 확인번호/);
  for (const open of [false, true]) {
    for (const hash of ["", "#invalid", "#" + "a".repeat(64), fragment]) {
      const calls = [];
      const { fields } = statusScreen(async (url, options) => {
        calls.push({ url, options });
        return new Response(null, { status: 404 });
      }, open, hash);
      const eligible = open && hash === fragment;
      assert.equal(fields.lookup.hidden, !eligible);
      assert.equal(fields.verification.hidden, !eligible);
      assert.equal(fields.notice.textContent.includes("일본"), eligible);
      assert.equal(calls.length, 0);
      if (!eligible) continue;
      for (const value of ["", "x".repeat(32), confirmation + "0"]) {
        fields.code.value = value;
        fields.lookup.onclick({ isTrusted: true });
      }
      assert.equal(calls.length, 0);
      fields.code.value = confirmation;
      fields.lookup.onclick({ isTrusted: true });
      await new Promise(setImmediate);
      assert.equal(calls.length, 1);
      const [{ url, options }] = calls;
      assert.equal(url.href, lookupOrigin + "/status");
      assert.equal(options.method, "POST");
      assert.equal(options.body, proof(fragment.slice(4)));
      assert.equal(options.mode, "cors");
      assert.equal(options.credentials, "omit");
      assert.equal(options.cache, "no-store");
      assert.equal(options.redirect, "error");
      assert.equal(options.referrerPolicy, "no-referrer");
      assert.equal(fields.code.value, "");
      assert.match(fields.notice.textContent, /확인할 수 없어요/);
    }
  }
});

test("leaving status removes details and ignores delayed success or failure on restoration", async () => {
  for (const timing of ["before", "loaded", "delayed", "failed"]) {
    let calls = 0;
    const pending = Promise.withResolvers();
    const { fields, window } = statusScreen(async () => {
      calls++;
      return { ok: true, json: () => pending.promise };
    });
    assert.equal(calls, 0);
    if (timing === "before") {
      window.dispatchEvent(new Event("pagehide"));
      fields.lookup.onclick({ isTrusted: true });
      assert.equal(calls, 0);
      assert.equal(fields.lookup.hidden, true);
      assert.doesNotMatch(fields.notice.textContent, /일본/);
      continue;
    }
    fields.code.value = confirmation;
    fields.lookup.onclick({ isTrusted: false });
    assert.equal(calls, 0);
    fields.lookup.onclick({ isTrusted: true });
    fields.lookup.onclick({ isTrusted: true });
    assert.equal(calls, 1);
    const entry = { state: "live", start: today(), end: today(2) };
    if (timing === "loaded") {
      pending.resolve(entry);
      await new Promise(setImmediate);
      assert.equal(fields.detail.hidden, false);
      assert.equal(fields.state.focused, true);
      assert.equal(fields.description.textContent, `게시 기간 ${entry.start} ~ ${entry.end} (한국 시간)`);
    }
    window.dispatchEvent(new Event("pagehide"));
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    const notice = fields.notice.textContent;
    assert.match(notice, /안내 메일의 링크를 다시 열어/);
    if (timing === "failed") pending.reject(503);
    else pending.resolve(entry);
    await new Promise(setImmediate);
    assert.equal(fields.state.textContent, "");
    assert.equal(fields.description.textContent, "");
    assert.equal(fields.detail.hidden, true);
    assert.equal(fields.notice.textContent, notice);
    if (timing !== "loaded") assert.equal(fields.receipt, undefined);
  }
});

test("switching links clears the first proof and result and ignores a late response", async () => {
  for (const timing of ["input", "loaded", "delayed", "failed"]) {
    const calls = [];
    const first = Promise.withResolvers();
    const { fields, navigate } = statusScreen(async (_, options) => {
      calls.push(options);
      return options.body === proof(fragment.slice(4)) ? first.promise : Response.json({ state: "ended" });
    });
    const click = () => fields.lookup.onclick({ isTrusted: true });
    fields.code.value = confirmation;
    const previous = timing === "input" ? undefined : click();
    if (timing === "loaded") {
      first.resolve(Response.json({ state: "live" }));
      await previous;
      assert.equal(fields.state.textContent, "게시 중");
    }
    const next = "b".repeat(64);
    navigate("#v2." + next, timing !== "input");
    if (timing === "delayed" || timing === "failed") assert.equal(calls[0].signal.aborted, true);
    assert.equal(fields.code.value, "");
    assert.equal(fields.detail.hidden, true);
    assert.equal(fields.state.textContent, "");
    assert.equal(fields.description.textContent, "");
    assert.equal(fields.lookup.hidden, false);
    await click();
    assert.equal(calls.length, previous ? 1 : 0);
    fields.code.value = "2".repeat(32);
    await click();
    assert.equal(calls.at(-1).body, next + "." + "2".repeat(32));
    if (timing === "failed") first.reject(new Error("offline"));
    else first.resolve(Response.json({ state: "live" }));
    await previous;
    assert.equal(fields.state.textContent, "승인 기간 종료");
    assert.equal(fields.state.focused, true);
    assert.equal(fields.notice.textContent, "");
    navigate("#invalid");
    assert.equal(fields.state.textContent, "");
    assert.equal(fields.lookup.hidden, true);
    assert.match(fields.notice.textContent, /다시 열어/);
    assert.equal(calls.length, previous ? 2 : 1);
  }
});

test("lookup errors require reopening the link and history never repeats a request", async () => {
  for (const status of [404, 429, 503]) {
    let count = 0;
    const { fields, navigate } = statusScreen(async () => {
      count++;
      return new Response(null, { status });
    });
    fields.code.value = confirmation;
    await fields.lookup.onclick({ isTrusted: true });
    assert.match(fields.notice.textContent, /메일의 링크를 다시 열어/);
    assert.equal(fields.notice.focused, true);
    assert.equal(fields.lookup.hidden, true);
    navigate(fragment);
    assert.equal(fields.code.value, "");
    assert.equal(fields.lookup.hidden, false);
    navigate("");
    assert.equal(fields.lookup.hidden, true);
    assert.equal(count, 1);
  }
  let calls = 0;
  const { fields, navigate } = statusScreen(() => calls++, false);
  navigate(fragment);
  fields.code.value = confirmation;
  await fields.lookup.onclick({ isTrusted: true });
  assert.equal(calls, 0);
  assert.equal(fields.lookup.hidden, true);
  assert.doesNotMatch(fields.notice.textContent, /일본/);
});

test("a stale single-link script cannot enable lookup in the new page", () => {
  const dir = path.join(promoteDir, "status");
  assert.match(fs.readFileSync(path.join(dir, "index.html"), "utf8"), /src="links\.js"/);
  const entry = fs.readFileSync(path.join(dir, "links.js"), "utf8");
  const fields = { lookup: { onclick: assert.fail }, verification: {}, duration: {}, notice: {} };
  const window = {};
  let replaced;
  require("node:vm").runInNewContext(entry.replace(/^import .*;\n/, ""), {
    window, document: { getElementById: id => fields[id] },
    location: { pathname: "/promote/status/" }, history: { replaceState(_, unused, value) { replaced = value; } },
  });
  window.onhashchange();
  assert.equal(replaced, "/promote/status/");
  assert.equal(fields.lookup.onclick, null);
  assert.equal(fields.lookup.hidden, true);
  assert.equal(fields.verification.hidden, true);
  assert.match(fields.notice.textContent, /다시 열어/);
});

test("unmigrated database never stores an original", async t => {
  const { db, env, originals } = await fixture(t);
  for (const change of ["ALTER TABLE applications DROP COLUMN confirmation_hash", "DROP TRIGGER receipt", "ALTER TABLE notifications DROP COLUMN payload_hash",
    "DROP INDEX applications_quota", "CREATE INDEX applications_recipient ON applications(email, received)",
    "DROP INDEX applications_quota; CREATE INDEX applications_quota ON applications(email, received)"]) {
    db.exec("SAVEPOINT missing");
    db.exec(change);
    assert.equal((await send(application(), env)).status, 503);
    assert.equal(originals.size, 0);
    db.exec("ROLLBACK TO missing");
  }
  db.exec("ALTER TABLE applications DROP COLUMN policy");
  assert.equal((await send(application(), env)).status, 503);
  assert.equal(originals.size, 0);
});

test("lost KV acknowledgements remove only unclaimed uploads during a concurrent retry", async t => {
  const { env, db, originals, mail, call } = await fixture(t);
  const put = env.APPLICATIONS.put;
  const lost = [];
  env.APPLICATIONS.put = (...args) => {
    put(...args);
    if (lost.length < 3) {
      lost.push(args[0]);
      throw Error("lost acknowledgement");
    }
  };
  const responses = await Promise.all(Array.from({ length: 4 }, () => send(application(), env)));
  assert.deepEqual(responses.map(r => r.status).sort(), [201, 503, 503, 503]);
  const { id } = await responses.find(r => r.status === 201).json();
  assert.deepEqual([...originals.keys()], [id]);
  assert.ok(!lost.includes(id));
  assert.equal((await call("admin/" + id + "/image")).status, 200);
  assert.equal(db.prepare("SELECT count(*) n FROM applications").get().n, 1);
  assert.equal(mail.length, 1);
});

test("KV cleanup spaces and bounds retries and leaves the original expiry on failure", async t => {
  const { env, db, originals, mail, worker } = await fixture(t);
  const put = env.APPLICATIONS.put;
  const times = new Map();
  const jobs = [];
  const ctx = { waitUntil(task) { jobs.push(task); } };
  env.APPLICATIONS.put = (key, value, options) => {
    times.set(key, [Date.now()]);
    put(key, value, options);
    throw Error("lost acknowledgement");
  };
  env.APPLICATIONS.delete = key => {
    const calls = times.get(key);
    calls.push(Date.now());
    if (calls.length === 2 || key === times.keys().next().value) throw Error("busy");
    originals.delete(key);
  };
  const start = Date.now();
  for (let attempt = 0; attempt < 2; attempt++) {
    const request = new Request("https://example.org/applications", {
      method: "POST", headers: { Origin: origin }, body: application(),
    });
    assert.equal((await worker.fetch(request, env, ctx)).status, 503);
  }
  assert.equal(jobs.length, 2);
  await Promise.all(jobs);
  for (const calls of times.values()) {
    assert.equal(calls.length, 3);
    const [write, first, retry] = calls;
    assert.ok(first - write >= 1000 && retry - first >= 1000);
  }
  const [retained] = times.keys();
  assert.deepEqual([...originals.keys()], [retained]);
  const { expiration } = originals.get(retained).options;
  assert.ok(expiration >= Math.floor((start + 30 * day) / 1000));
  assert.ok(expiration <= Math.floor((times.get(retained)[0] + 30 * day) / 1000));
  assert.equal(db.prepare("SELECT count(*) n FROM applications").get().n, 0);
  assert.equal(mail.length, 0);
});

async function delayInsert(env, fields) {
  const prepare = env.DB.prepare;
  let commit;
  env.DB.prepare = sql => {
    if (!sql.includes("INSERT INTO applications")) return prepare(sql);
    return { bind: (...args) => ({ first: async () => {
      commit = () => prepare(sql).bind(...args).first();
      throw Error("write timed out");
    } }) };
  };
  assert.equal((await send(application(fields), env)).status, 503);
  env.DB.prepare = prepare;
  return commit;
}

test("an empty read after a D1 timeout cannot discard a late commit", async t => {
  const { env, db, originals, mail, call, worker } = await fixture(t);
  const commit = await delayInsert(env);
  assert.equal(db.prepare("SELECT count(*) n FROM applications").get().n, 0);
  const { id } = await commit();
  for (const response of await Promise.all([send(application(), env), send(application(), env)])) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { id });
  }
  assert.equal(mail.length, 1);
  assert.equal((await call("admin/" + id + "/image")).status, 200);
  const { options } = originals.get(id);
  assert.equal(options.expiration, Math.floor(db.prepare("SELECT expires FROM applications").get().expires / 1000));
  db.exec("UPDATE applications SET expires=0");
  assert.equal((await call("admin/" + id + "/image")).status, 404);
  await worker.scheduled({}, env);
  assert.equal(db.prepare("SELECT count(*) n FROM notifications").get().n, 0);
});

for (const [stage, count] of [["insert", 1], ["insert", 2], ["insert", 4], ["quota", 2], ["constraint", 1]]) {
  test(`late commit at ${stage} with concurrency ${count} yields one receipt and one mail request`, async t => {
    const { env, db, originals, mail, call } = await fixture(t);
    const prior = stage === "quota" ? 2 : 0;
    for (let i = 0; i < prior; i++) assert.equal((await send(application({ title: String(i) }), env)).status, 201);
    const commit = await delayInsert(env);
    const prepare = env.DB.prepare;
    // Hold every retry after its first empty lookup, then commit the timed-out write.
    const target = stage === "quota" ? "count(*) AS total" : "INSERT INTO applications";
    let release, waiting = 0;
    const ready = new Promise(resolve => { release = resolve; });
    env.DB.prepare = sql => {
      if (!sql.includes(target)) return prepare(sql);
      return { bind: (...args) => ({ first: async () => {
        if (++waiting === count) release(commit());
        await ready;
        if (stage === "constraint") throw Error("D1_ERROR: test: SQLITE_CONSTRAINT");
        return prepare(sql).bind(...args).first();
      } }) };
    };
    const responses = await Promise.all(Array.from({ length: count }, () => send(application(), env)));
    env.DB.prepare = prepare;
    assert.equal(waiting, count);
    const { id } = await ready;
    for (const response of responses) {
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { id });
    }
    assert.equal(mail.length, prior + 1);
    assert.equal(originals.size, prior + 1);
    assert.equal((await call("admin/" + id + "/image")).status, 200);
    const detail = await (await call("admin/" + id)).json();
    assert.deepEqual(detail.mail, [{ event: "received", state: "accepted", attempts: 1, retry: false }]);
    assert.equal((await call("admin/" + id + "/retry/received", "1")).status, 409);
    assert.equal((await send(application(), env)).status, 200);
    if (prior) assert.equal((await send(application({ title: "new" }), env)).status, 429);
    assert.equal(db.prepare("SELECT count(*) n FROM applications").get().n, prior + 1);
    assert.equal(mail.length, prior + 1);
  });
}

test("late commit after an empty lookup recovers yesterday's application until expiry", async t => {
  const { env, mail } = await fixture(t);
  const now = Date.parse("2030-01-01T14:59:59Z");
  t.mock.method(Date, "now", () => now);
  const fields = { start: today(), end: today() };
  const commit = await delayInsert(env, fields);
  Date.now.mock.mockImplementation(() => now + 1000);
  const prepare = env.DB.prepare;
  let winner;
  env.DB.prepare = sql => {
    if (!sql.includes("a.fingerprint")) return prepare(sql);
    return { bind: (...args) => ({ first: async () => {
      const result = await prepare(sql).bind(...args).first();
      env.DB.prepare = prepare;
      winner = await commit();
      return result;
    } }) };
  };
  const response = await send(application(fields), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { id: winner.id });
  Date.now.mock.mockImplementation(() => now + 30 * day);
  assert.equal((await send(application(fields), env)).status, 400);
  assert.equal(mail.length, 1);
});

test("a recovered receipt does not restart the rolling 24-hour quota", async t => {
  const { env, originals, mail } = await fixture(t);
  const now = Date.parse("2030-01-01T14:59:59Z");
  t.mock.method(Date, "now", () => now);
  const fields = { start: today(1), end: today(2) };
  const { id } = await (await send(application(fields), env)).json();
  Date.now.mock.mockImplementation(() => now + 1000);
  for (const title of ["two", "three"]) await send(application({ title }), env);
  Date.now.mock.mockImplementation(() => now + day - 1);
  assert.deepEqual(await (await send(application(fields), env)).json(), { id });
  assert.equal((await send(application({ ...fields, title: "four" }), env)).status, 429);
  Date.now.mock.mockImplementation(() => now + day);
  assert.equal((await send(application({ ...fields, title: "four" }), env)).status, 201);
  assert.equal(originals.size, 4);
  assert.equal(mail.length, 4);
});

test("applicant retries leave attempted receipt mail to the administrator", async t => {
  const { env, call, remote, db } = await fixture(t);
  for (const [status, state] of [[503, "unknown"], [422, "failed"]]) {
    const fields = { title: state };
    remote.mockImplementationOnce(() => new Response(null, { status }));
    const { id } = await (await send(application(fields), env)).json();
    const count = remote.callCount();
    const path = "admin/" + id;
    assert.equal((await send(application(fields), env)).status, 200);
    assert.equal(remote.callCount(), count);
    assert.deepEqual((await (await call(path)).json()).mail, [{ event: "received", state, attempts: 1, retry: true }]);
    assert.equal((await call(path + "/retry/received", "1")).status, 204);
    assert.equal(remote.callCount(), count + 1);
    db.prepare("UPDATE notifications SET state='sending' WHERE application=?").run(id);
    assert.equal((await send(application(fields), env)).status, 200);
    assert.equal(remote.callCount(), count + 1);
  }
});

for (const quota of [false, true]) {
  test(`failed reconciliation after ${quota ? "quota" : "constraint"} rejection cleans the losing upload`, async t => {
    const { env, db, originals, mail } = await fixture(t);
    if (quota) {
      for (const title of ["one", "two"]) await send(application({ title }), env);
      const put = env.APPLICATIONS.put;
      env.APPLICATIONS.put = async (...args) => {
        env.APPLICATIONS.put = put;
        await send(application({ title: "three" }), env);
        put(...args);
      };
    } else {
      db.exec("CREATE TRIGGER reject BEFORE INSERT ON applications BEGIN SELECT raise(ABORT, 'test'); END");
    }
    const prepare = env.DB.prepare;
    let attempted = false;
    env.DB.prepare = sql => {
      if (sql.includes("INSERT INTO applications")) attempted = true;
      if (attempted && sql.includes("a.fingerprint")) throw Error("read unavailable");
      return prepare(sql);
    };
    assert.equal((await send(application(), env)).status, 503);
    assert.ok(attempted);
    assert.equal(mail.length, quota ? 3 : 0);
    assert.equal(originals.size, mail.length);
    assert.deepEqual(new Set(originals.keys()), new Set(db.prepare("SELECT id FROM applications").all().map(row => row.id)));
  });
}

test("confirmed quota rejection after upload removes only the losing original", async t => {
  const { env, db, originals, mail } = await fixture(t);
  for (const title of ["one", "two"]) assert.equal((await send(application({ title }), env)).status, 201);
  const responses = await Promise.all(["three", "four"].map(title => send(application({ title }), env)));
  assert.deepEqual(responses.map(r => r.status).sort(), [201, 429]);
  assert.deepEqual(new Set(originals.keys()), new Set(db.prepare("SELECT id FROM applications").all().map(r => r.id)));
  assert.equal(mail.length, 3);
});

test("a D1 constraint rejection is distinct from an unknown write failure", async t => {
  const { db, env, originals, mail, call } = await fixture(t);
  const prepare = env.DB.prepare;
  let message = "D1_ERROR: test: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)";
  env.DB.prepare = sql => sql.includes("INSERT INTO applications")
    ? { bind: () => ({ first: async () => { throw Error(message); } }) }
    : prepare(sql);
  assert.equal((await send(application(), env)).status, 503);
  assert.equal(originals.size, 0);
  message = "D1_ERROR: Network connection lost.";
  const start = Date.now();
  assert.equal((await send(application(), env)).status, 503);
  assert.equal(db.prepare("SELECT count(*) n FROM applications").get().n, 0);
  assert.equal(originals.size, 1);
  const [[id, { options }]] = originals;
  assert.ok(options.expiration >= Math.floor((start + 30 * day) / 1000));
  assert.ok(options.expiration <= Math.floor((Date.now() + 30 * day) / 1000));
  assert.equal((await call("admin/" + id + "/image")).status, 404);
  assert.equal(mail.length, 0);
});

test("storage failure rolls back a candidate without deleting a committed original", async t => {
  const { db, env, originals, mail } = await fixture(t);
  db.exec("CREATE TRIGGER abort_insert BEFORE INSERT ON applications BEGIN SELECT raise(ABORT, 'test'); END");
  assert.equal((await send(application(), env)).status, 503);
  assert.equal(originals.size, 0);
  assert.equal(mail.length, 0);
  db.exec("DROP TRIGGER abort_insert");
  const prepare = env.DB.prepare;
  env.DB.prepare = sql => {
    if (!sql.includes("INSERT INTO applications")) return prepare(sql);
    return { bind: (...args) => ({ first: async () => {
      await prepare(sql).bind(...args).first();
      throw Error("response lost");
    } }) };
  };
  const created = await send(application(), env);
  assert.equal(created.status, 201);
  const { id } = await created.json();
  assert.ok(originals.has(id));
  assert.deepEqual(await (await send(application(), env)).json(), { id });
  assert.equal(mail.length, 1);
});

test("identical retry across KST midnight returns the existing receipt only", async t => {
  const { env, originals, mail } = await fixture(t);
  const now = Date.parse("2030-01-01T14:59:59Z");
  t.mock.method(Date, "now", () => now);
  const dates = { start: today(), end: today() };
  const first = await (await send(application(dates), env)).json();
  Date.now.mock.mockImplementation(() => now + 1000);
  const repeated = await send(application(dates), env);
  assert.equal(repeated.status, 200);
  assert.deepEqual(await repeated.json(), first);
  for (const change of [{ email: "other@example.org" }, { transfer: "" }, { title: "other" }]) {
    assert.equal((await send(application({ ...dates, ...change }), env)).status, 400);
  }
  assert.equal(mail.length, 1);
  assert.equal(originals.size, 1);
});

test("provider conflicts on retry are never reported as accepted", async t => {
  const { env, call, remote } = await fixture(t);
  remote.mockImplementation(() => new Response(null, { status: 503 }));
  const { id } = await (await send(application(), env)).json();
  const path = "admin/" + id;
  await call(path + "/review", "");
  await call(path + "/approve", approval());
  remote.mockImplementation(() => new Response(null, { status: 409 }));
  const results = [];
  for (const event of ["received", "approved"]) results.push((await call(path + "/retry/" + event, "1")).status);
  assert.deepEqual(results, [409, 409]);
  assert.equal(remote.callCount(), 4);
  assert.ok((await (await call(path)).json()).mail.every(item => !item.retry && item.state === "unknown"));
  assert.equal((await call(path + "/retry/approved", "2")).status, 409);
  assert.equal(remote.callCount(), 4);
});

test("ended approval does not imply display", async () => {
  const { fields } = statusScreen(async () => Response.json({ state: "ended", start: today(-2), end: today(-1) }));
  fields.code.value = confirmation;
  await fields.lookup.onclick({ isTrusted: true });
  assert.match(fields.description.textContent, /승인 기간/);
  assert.doesNotMatch(fields.description.textContent, /게시 기간/);
});

test("inconclusive write and read keep the original and recover one pending receipt on retry", async t => {
  const { db, env, originals, mail } = await fixture(t);
  const prepare = env.DB.prepare;
  env.DB.prepare = sql => {
    if (!sql.includes("INSERT INTO applications")) return prepare(sql);
    return { bind: (...args) => ({ first: async () => {
      await prepare(sql).bind(...args).first();
      env.DB.prepare = () => { throw Error("unavailable"); };
      throw Error("response lost");
    } }) };
  };
  assert.equal((await send(application(), env)).status, 503);
  const { id } = db.prepare("SELECT id FROM applications").get();
  assert.ok(originals.has(id));
  assert.equal(mail.length, 0);
  env.DB.prepare = prepare;
  for (const result of await Promise.all([send(application(), env), send(application(), env)])) {
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { id });
  }
  assert.equal(mail.length, 1);
  assert.equal(originals.size, 1);
});

test("old and missing policy records stay private but remain readable, revocable and expirable", async t => {
  const { env, db, call, worker, remote } = await fixture(t, true);
  env.PUBLIC_FEED_ENABLED = "true";
  for (const policy of [null, "1999-12-31"]) {
    const { id } = await (await send(application({ title: policy || "legacy" }), env)).json();
    const path = "admin/" + id;
    await call(path + "/review", "");
    const set = db.prepare("UPDATE applications SET policy=? WHERE id=?");
    set.run(policy, id);
    assert.equal((await call(path + "/approve", approval())).status, 409);
    set.run(testPolicy, id);
    assert.equal((await call(path + "/approve", approval())).status, 204);
    const { public_id, token } = db.prepare("SELECT public_id, token FROM applications WHERE id=?").get(id);
    set.run(policy, id);
    db.prepare("UPDATE notifications SET state='unknown' WHERE application=?").run(id);
    const attempts = remote.callCount();
    const detail = await (await call(path)).json();
    assert.equal(detail.policyCurrent, false);
    assert.ok(detail.mail.every(item => !item.retry));
    assert.equal((await (await call("status", proof(token), null)).json()).state, "approved");
    assert.deepEqual(await (await call("promotions")).json(), []);
    assert.equal((await call("promotions/" + public_id + ".png")).status, 404);
    for (const event of ["received", "approved"]) {
      assert.equal((await call(path + "/retry/" + event, "1")).status, 409);
    }
    assert.equal((await call(path + "/withdraw", "")).status, 204);
    assert.equal(remote.callCount(), attempts);
  }
  db.exec("UPDATE applications SET expires=0");
  await worker.scheduled({}, env);
  assert.equal(db.prepare("SELECT count(*) AS n FROM notifications").get().n, 0);
});

test("older attempts without a matching request hash cannot be resent within 23 hours", async t => {
  const { env, db, call, remote } = await fixture(t);
  remote.mockImplementation(() => { throw Error("no response"); });
  const { id } = await (await send(application(), env)).json();
  const path = "admin/" + id;
  await call(path + "/review", "");
  await call(path + "/approve", approval());
  assert.equal(remote.callCount(), 2);
  for (const hash of [null, "a".repeat(64)]) {
    db.prepare("UPDATE notifications SET payload_hash=?").run(hash);
    for (const event of ["received", "approved"]) {
      assert.equal((await call(path + "/retry/" + event, "1")).status, 409);
    }
    assert.equal(remote.callCount(), 2);
    assert.ok((await (await call(path)).json()).mail.every(item => !item.retry));
    assert.ok(db.prepare("SELECT attempts FROM notifications").all().every(row => row.attempts === 1));
  }
});

test("intake check exposes only policy and generation, with its own rate limit key", async t => {
  const { env, call, db, originals, mail } = await fixture(t);
  const keys = [];
  env.RATE_LIMITER = { limit: async ({ key }) => ({ success: !keys.includes(key) && keys.push(key) }) };
  const response = await call("intake", undefined, null);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const meta = await response.json();
  assert.deepEqual(Object.keys(meta).sort(), ["generation", "policy"]);
  assert.match(meta.generation, /^[a-f0-9]{32}$/);
  assert.equal(meta.policy, testPolicy);
  assert.equal((await call("intake", undefined, null)).status, 429);
  assert.equal((await call("intake", undefined, null, null)).status, 403);
  assert.equal((await call("intake", "")).status, 405);
  assert.equal((await call("intake?q=1")).status, 404);
  assert.equal(mail.length + originals.size, 0);
  assert.equal((await send(application(), env)).status, 201);
  assert.equal(keys.length, 2);
  env.RATE_LIMITER = allow;
  env.PROMOTIONS_ENABLED = "false";
  assert.equal((await call("intake")).status, 503);
  env.PROMOTIONS_ENABLED = "true";
  const store = env.APPLICATIONS;
  delete env.APPLICATIONS;
  assert.equal((await call("intake")).status, 503);
  env.APPLICATIONS = store;
  const legacy = application();
  legacy.delete("generation");
  assert.equal((await send(legacy, env)).status, 409);
  db.exec("DROP TRIGGER rotate_intake");
  assert.equal((await call("intake")).status, 503);
  assert.equal((await send(application({ title: "two" }), env)).status, 503);
  assert.equal(originals.size, 1);
});

// These operations run only on the in-memory fixture. No management route is added.
function restrictionCase({ db, originals }) {
  const row = id => db.prepare("SELECT * FROM applications WHERE id=?").get(id);
  const notices = id => db.prepare("SELECT * FROM notifications WHERE application=? ORDER BY event").all(id);
  const generation = () => db.prepare("SELECT generation FROM intake").get().generation;
  const restrict = ({ id, received, restriction }, next) => db.prepare(`UPDATE applications SET restriction=?
    WHERE id=? AND received=? AND restriction=? AND (restriction='none' OR restriction='publication' AND ?='stopped')`)
    .run(next, id, received, restriction, next).changes;
  function erase({ id, received }) {
    assert.equal(originals.has(id), false);
    const sql = fs.readFileSync(path.join(__dirname, "../workers/promotions.sql"), "utf8");
    const rotation = sql.match(/CREATE TRIGGER rotate_intake[\s\S]+?\nEND;/)[0].slice(0, -1);
    return db.prepare(`DELETE FROM applications WHERE id=? AND received=? AND restriction='stopped'
      AND EXISTS (SELECT 1 FROM intake WHERE singleton=1 AND typeof(generation)='text'
        AND length(CAST(generation AS BLOB))=32 AND length(generation)=32 AND generation NOT GLOB '*[^0-9a-f]*')
      AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='rotate_intake' AND sql=?)
      AND NOT EXISTS (SELECT 1 FROM notifications WHERE application=applications.id AND state IN ('sending','unknown'))`)
      .run(id, received, rotation).changes;
  }
  return { row, notices, generation, restrict, erase };
}

test("intake migration of the empty prior schema matches a fresh installation", () => {
  const { DatabaseSync } = require("node:sqlite");
  const sql = fs.readFileSync(path.join(__dirname, "../workers/promotions.sql"), "utf8");
  const offset = sql.indexOf("-- Intake safeguards.");
  const verifier = sql.indexOf("ALTER TABLE applications ADD COLUMN confirmation_hash");
  assert.ok(verifier > offset);
  assert.ok(offset > 0);
  const fresh = new DatabaseSync(":memory:");
  const prior = new DatabaseSync(":memory:");
  const definitions = db => db.prepare("SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all();
  try {
    fresh.exec(sql);
    prior.exec(sql.slice(0, offset));
    assert.equal(definitions(prior).length, 6);
    prior.exec(sql.slice(offset, verifier));
    prior.exec(sql.slice(verifier));
    assert.deepEqual(definitions(prior), definitions(fresh));
    for (const db of [fresh, prior]) {
      assert.equal(db.prepare("SELECT count(*) n FROM applications").get().n, 0);
      assert.equal(db.prepare("SELECT count(*) n FROM notifications").get().n, 0);
      assert.equal(db.prepare("SELECT count(*) n FROM intake").get().n, 1);
      for (const value of [Buffer.from(testGeneration), testGeneration + "\0x", "A".repeat(32), "0".repeat(31)]) {
        assert.throws(() => db.prepare("UPDATE intake SET generation=?").run(value), /CHECK constraint/);
      }
      const indexes = db.prepare("PRAGMA index_list(applications)").all();
      assert.equal(indexes.find(index => index.name === "applications_quota")?.partial, 1);
      assert.ok(!indexes.some(index => index.name === "applications_recipient"));
      assert.throws(() => db.exec(sql.slice(offset)));
    }
  } finally {
    prior.close();
    fresh.close();
  }
});

test("publication restriction preserves the decision while processing stop blocks only its own row", async t => {
  const f = await fixture(t);
  const { env, call, originals, mail, db, worker } = f;
  const { row, notices, restrict, generation } = restrictionCase(f);
  env.PUBLIC_FEED_ENABLED = "true";
  const paths = [];
  for (const title of ["one", "two", "three"]) {
    const { id } = await (await send(application({ title }), env)).json();
    const path = "admin/" + id;
    await call(path + "/review", "");
    assert.equal((await call(path + "/approve", approval())).status, 204);
    paths.push(row(id));
  }
  const [a, b, c] = paths;
  const path = "admin/" + a.id;
  const own = () => call("status", proof(a.token), null);
  const list = async () => (await call("promotions")).json();
  const log = notices(a.id);
  const other = notices(b.id);
  assert.equal(restrict({ ...a, received: a.received + 1 }, "stopped"), 0);
  assert.equal(restrict({ ...a, id: a.id.slice(0, 12) }, "stopped"), 0);
  assert.equal((await list()).length, 3);
  assert.equal(restrict(a, "publication"), 1);
  assert.equal(restrict(a, "stopped"), 0);
  assert.equal((await (await own()).json()).state, "approved");
  assert.equal((await (await call(path)).json()).state, "approved");
  assert.equal((await call(path + "/image")).status, 200);
  env.PUBLIC_FEED_ENABLED = "false";
  env.PUBLIC_FEED_ENABLED = "true";
  assert.equal((await list()).length, 2);
  assert.equal((await call("promotions/" + a.public_id + ".png")).status, 404);
  assert.equal((await send(application({ title: "four" }), env)).status, 429);
  assert.equal(restrict(row(a.id), "stopped"), 1);
  for (const [suffix, body] of [[""], ["/image"], ["/review", ""], ["/approve", approval()],
    ["/reject", "test"], ["/withdraw", ""], ["/retry/received", "1"], ["/retry/approved", "1"]]) {
    assert.equal((await call(path + suffix, body)).status, 404);
  }
  assert.equal((await own()).status, 404);
  assert.equal((await (await call("admin")).json()).length, 2);
  assert.equal((await send(application({ title: "one" }), env)).status, 409);
  assert.deepEqual(notices(a.id), log);
  assert.deepEqual({ ...row(a.id) }, { ...a, restriction: "stopped" });
  assert.equal(generation(), testGeneration);
  assert.equal(originals.size, 3);
  db.prepare("UPDATE applications SET expires=0 WHERE id=?").run(c.id);
  await worker.scheduled({}, env);
  assert.equal(row(c.id), undefined);
  assert.deepEqual(row(b.id), b);
  assert.deepEqual(notices(b.id), other);
  assert.equal((await call("status", proof(b.token), null)).status, 200);
  assert.equal((await call("promotions/" + b.public_id + ".png")).status, 200);
  assert.equal(mail.length, 6);
});

test("only confirmed erasure rotates intake and fences late inserts without changing other fingerprints", async t => {
  const f = await fixture(t);
  const { db, env, originals, mail, call } = f;
  const { row, notices, restrict, erase, generation } = restrictionCase(f);
  const { id: b } = await (await send(application({ title: "other" }), env)).json();
  const keep = row(b);
  const history = notices(b);
  const late = await delayInsert(env);
  const { id } = await (await send(application(), env)).json();
  const a = row(id);
  assert.equal(restrict(a, "stopped"), 1);
  originals.delete(id);
  assert.equal(erase({ ...a, received: a.received + 1 }), 0);
  assert.equal(generation(), testGeneration);
  db.exec("CREATE TRIGGER interrupt BEFORE UPDATE ON intake BEGIN SELECT raise(ABORT,'busy'); END");
  assert.throws(() => erase(a));
  assert.ok(row(id));
  assert.equal(notices(id).length, 1);
  assert.equal(generation(), testGeneration);
  db.exec("DROP TRIGGER interrupt");
  assert.equal(erase(a), 1);
  const next = generation();
  assert.notEqual(next, testGeneration);
  assert.equal(erase(a), 0);
  assert.equal(generation(), next);
  assert.equal(row(id), undefined);
  assert.equal(notices(id).length, 0);
  assert.equal(await late(), undefined);
  const count = originals.size;
  assert.equal((await send(application(), env)).status, 409);
  assert.equal(originals.size, count);
  assert.equal((await call("status", proof(a.token), null)).status, 404);
  assert.deepEqual(await (await send(application({ title: "other", generation: next }), env)).json(), { id: b });
  assert.deepEqual(row(b), keep);
  assert.deepEqual(notices(b), history);
  assert.equal(mail.length, 2);
  const fresh = await send(application({ generation: next }), env);
  assert.equal(fresh.status, 201);
  assert.notEqual((await fresh.json()).id, id);
  assert.equal(mail.length, 3);
});

test("intake rotation after KV put rejects the final insert and releases the losing upload", async t => {
  const f = await fixture(t);
  const { env, originals, mail } = f;
  const { row, restrict, erase } = restrictionCase(f);
  const { id } = await (await send(application(), env)).json();
  const a = row(id);
  const put = env.APPLICATIONS.put;
  env.APPLICATIONS.put = (...args) => {
    put(...args);
    assert.equal(restrict(a, "stopped"), 1);
    originals.delete(id);
    assert.equal(erase(a), 1);
  };
  assert.equal((await send(application({ title: "other" }), env)).status, 409);
  assert.equal(originals.size, 0);
  assert.equal(mail.length, 1);
});

test("a stop after a receipt claim prevents sending, including retries", async t => {
  const f = await fixture(t);
  const { env, db, mail, call } = f;
  const { row, restrict, notices } = restrictionCase(f);
  const prepare = env.DB.prepare;
  const pause = Promise.withResolvers();
  const claimed = Promise.withResolvers();
  env.DB.prepare = sql => {
    if (!sql.includes("SET state='sending'")) return prepare(sql);
    return { bind: (...args) => ({ first: async () => {
      const result = await prepare(sql).bind(...args).first();
      claimed.resolve();
      await pause.promise;
      return result;
    } }) };
  };
  const request = send(application(), env);
  await claimed.promise;
  const { id } = db.prepare("SELECT id FROM applications").get();
  assert.equal(notices(id)[0].state, "sending");
  assert.equal(restrict(row(id), "stopped"), 1);
  pause.resolve();
  assert.equal((await request).status, 409);
  assert.equal((await call("admin/" + id + "/retry/received", "1")).status, 404);
  assert.equal(mail.length, 0);
  assert.equal(notices(id)[0].state, "failed");
});

test("an in-flight provider result survives a stop and cannot be erased or retried while unknown", async t => {
  const f = await fixture(t);
  const { env, originals, call, remote } = f;
  const { row, restrict, notices, erase, generation } = restrictionCase(f);
  const { id } = await (await send(application(), env)).json();
  const a = row(id);
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  remote.mockImplementation(async () => { started.resolve(); return pending.promise; });
  await call("admin/" + id + "/review", "");
  const decision = call("admin/" + id + "/reject", "test");
  await started.promise;
  assert.equal(restrict(a, "stopped"), 1);
  originals.delete(id);
  assert.equal(erase(a), 0);
  pending.reject(Error("unknown"));
  assert.equal((await decision).status, 404);
  assert.equal(notices(id).find(n => n.event === "rejected").state, "unknown");
  assert.equal(erase(a), 0);
  assert.equal(generation(), testGeneration);
  assert.equal((await call("admin/" + id + "/retry/rejected", "1")).status, 404);
  assert.equal(remote.callCount(), 2);
});

test("a late original or stale publication read is not returned after a stop", async t => {
  const f = await fixture(t);
  const { env, call, originals } = f;
  const { row, restrict } = restrictionCase(f);
  env.PUBLIC_FEED_ENABLED = "true";
  const { id } = await (await send(application(), env)).json();
  const path = "admin/" + id;
  await call(path + "/review", "");
  await call(path + "/approve", approval());
  const a = row(id);
  const prepare = env.DB.prepare;
  env.DB.prepare = sql => {
    if (!sql.includes("SELECT publication FROM")) return prepare(sql);
    return { bind: (...args) => ({ first: async () => {
      const old = await prepare(sql).bind(...args).first();
      restrict(a, "publication");
      return old;
    } }) };
  };
  assert.equal((await call("promotions/" + a.public_id + ".png")).status, 404);
  env.APPLICATIONS.get = () => {
    restrict(row(id), "stopped");
    return originals.get(id).value;
  };
  assert.equal((await call(path + "/image")).status, 404);
});

test("a stopped duplicate reveals only the restriction even after a lost insert response", async t => {
  const f = await fixture(t);
  const { env, originals, mail } = f;
  const { row, restrict } = restrictionCase(f);
  const prepare = env.DB.prepare;
  const matches = [];
  env.DB.prepare = sql => {
    if (!sql.includes("INSERT INTO applications") && !sql.includes("a.fingerprint")) return prepare(sql);
    return { bind: (...args) => ({ first: async () => {
      const result = await prepare(sql).bind(...args).first();
      if (sql.includes("INSERT INTO applications")) {
        assert.equal(restrict(row(result.id), "stopped"), 1);
        throw Error("lost response");
      }
      if (result) matches.push({ ...result });
      return result;
    } }) };
  };
  for (let i = 0; i < 2; i++) {
    const response = await send(application(), env);
    assert.equal(response.status, 409);
    assert.equal(await response.text(), "");
  }
  assert.equal(originals.size, 1);
  assert.equal(row([...originals.keys()][0]).restriction, "stopped");
  assert.equal(mail.length, 0);
  assert.deepEqual(matches, Array(2).fill({ restriction: "stopped", matches: null, id: null, token: null, pending: null }));
});

test("a stopped pending receipt never sends but an unrelated pending receipt recovers", async t => {
  const f = await fixture(t);
  const { mail, env, originals } = f;
  const { row, restrict, notices, generation, erase } = restrictionCase(f);
  const a = await (await delayInsert(env, { title: "one" }))();
  const b = await (await delayInsert(env, { title: "two" }))();
  const prior = row(a.id);
  restrict(prior, "stopped");
  assert.equal((await send(application({ title: "one" }), env)).status, 409);
  assert.equal(notices(a.id)[0].attempts, 0);
  originals.delete(a.id);
  assert.equal(erase(prior), 1);
  const res = await send(application({ title: "two", generation: generation() }), env);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: b.id });
  assert.equal(mail.length, 1);
});

test("multipart retries replace the filename without changing the selected image", async () => {
  for (const type of ["image/png", "image/jpeg"]) {
    const file = new File(["sample bytes"], 'private-"이름"\r\n.txt', { type });
    const uploads = [];
    const { elements, listeners } = applicationScreen("true", testPolicy, exampleNotice(),
      withApproval(formScript, exampleNotice()), async (_, { body }) => {
        uploads.push(body.getAll("image"));
        return new Response(null, { status: 503 });
      });
    elements.image.files = [file];
    await listeners.submit({ preventDefault() {} });
    await listeners.submit({ preventDefault() {} });
    assert.equal(elements.image.files[0], file);
    assert.equal(uploads.length, 2);
    for (const images of uploads) {
      assert.equal(images.length, 1);
      assert.equal(images[0].name, "banner");
      assert.equal(images[0].type, type);
      assert.deepEqual(await images[0].arrayBuffer(), await file.arrayBuffer());
    }
  }
});

test("only a successful fresh intake check can precede a valid submission", async () => {
  const source = withApproval(formScript, exampleNotice());
  const posts = [], checks = [];
  const responses = [
    () => { throw Error("offline"); }, () => new Response(null, { status: 503 }),
    () => new Response(null, { status: 429 }), () => Response.json({ generation: testGeneration, policy: testPolicy }),
    () => metadata("invalid"), () => Response.redirect("https://example.org/"),
    () => Response.json({ policy: testPolicy, generation: testGeneration, open: false }, { headers: { "Cache-Control": "no-store" } }),
    () => metadata(testGeneration, today(1)),
  ];
  const screen = applicationScreen("true", testPolicy, exampleNotice(), source,
    (_, options) => posts.push(options), (url, options) => {
      checks.push(url);
      assert.equal(url.origin, "https://intake.example.org");
      assert.equal(url.pathname, "/intake");
      assert.equal(options.mode, "cors");
      assert.equal(url.search, "");
      assert.equal(options.body, undefined);
      assert.equal(options.credentials, "omit");
      assert.equal(options.referrerPolicy, "no-referrer");
      assert.equal(options.redirect, "error");
      assert.equal(options.cache, "no-store");
      return responses.shift()();
    });
  const submit = () => screen.listeners.submit({ preventDefault() {} });
  screen.elements.consent.checked = false;
  await submit();
  screen.elements.consent.checked = true;
  screen.elements.transfer.checked = false;
  await submit();
  assert.equal(checks.length, 0);
  screen.elements.transfer.checked = true;
  for (let i = 0; i < 8; i++) await submit();
  assert.equal(checks.length, 8);
  assert.equal(posts.length, 0);
  assert.equal(screen.elements.consent.checked || screen.elements.transfer.checked, false);
});

test("intake retries never refresh a generation without both consents again", async () => {
  let next = testGeneration, checks = 0;
  const posts = [];
  const screen = applicationScreen("true", testPolicy, exampleNotice(), withApproval(formScript, exampleNotice()),
    (_, options) => {
      posts.push(options.body.get("generation"));
      return new Response(null, { status: posts.length === 1 ? 503 : 409 });
    }, () => { checks++; return metadata(next); });
  const submit = () => screen.listeners.submit({ preventDefault() {} });
  screen.elements.title.value = "keep";
  await submit();
  next = "2".repeat(32);
  await submit();
  assert.equal(screen.elements.title.value, "keep");
  assert.equal(screen.elements.consent.checked || screen.elements.transfer.checked, false);
  await submit();
  screen.elements.consent.checked = true;
  await submit();
  assert.deepEqual(posts, [testGeneration]);
  screen.elements.transfer.checked = true;
  await submit();
  assert.equal(checks, 3);
  assert.deepEqual(posts, [testGeneration, next]);
  assert.equal(screen.elements.consent.checked || screen.elements.transfer.checked, false);
});

test("an old intake response cannot send after editing or leaving the page", async () => {
  for (const event of ["pagehide", "input"]) {
    const pending = Promise.withResolvers();
    let checks = 0, posts = 0;
    const screen = applicationScreen("true", testPolicy, exampleNotice(), withApproval(formScript, exampleNotice()),
      () => posts++, () => { checks++; return pending.promise; });
    const submit = () => screen.listeners.submit({ preventDefault() {} });
    const first = submit();
    await submit();
    screen.listeners[event]();
    pending.resolve(metadata());
    await first;
    assert.equal(checks, 1);
    assert.equal(posts, 0);
  }
});

test("a stale notice or missing consent cannot send even the first request abroad", async () => {
  for (const change of [
    screen => { screen.elements.consent.checked = false; },
    screen => { screen.elements.transfer.checked = false; },
    screen => { screen.form.dataset.open = "false"; },
    screen => { screen.elements.policy.value = ""; },
    screen => { screen.ids["application-notice"].innerHTML = ""; },
  ]) {
    let calls = 0;
    const screen = applicationScreen("true", testPolicy, exampleNotice(), withApproval(formScript, exampleNotice()),
      () => calls++, () => { calls++; return metadata(); });
    screen.listeners.input({ target: screen.elements.title });
    assert.equal(calls, 0);
    change(screen);
    await screen.listeners.submit({ preventDefault() {} });
    assert.equal(calls, 0);
  }
});

test("a late intake response cannot submit a silently changed form or notice", async () => {
  for (const change of [
    screen => { screen.elements.title.value = "changed"; },
    screen => { screen.form.dataset.open = "false"; },
    screen => { screen.ids["application-notice"].innerHTML = ""; },
  ]) {
    const pending = Promise.withResolvers();
    let posts = 0;
    const screen = applicationScreen("true", testPolicy, exampleNotice(), withApproval(formScript, exampleNotice()),
      () => posts++, () => pending.promise);
    const first = screen.listeners.submit({ preventDefault() {} });
    change(screen);
    pending.resolve(metadata());
    await first;
    assert.equal(posts, 0);
    assert.equal(screen.elements.consent.checked || screen.elements.transfer.checked, false);
  }
});

test("a generation change does not lose a valid retry date across Korean midnight", async t => {
  const now = Date.parse("2030-01-01T14:59:59Z");
  t.mock.method(Date, "now", () => now);
  let value = testGeneration;
  const screen = applicationScreen("true", testPolicy, exampleNotice(), withApproval(formScript, exampleNotice()),
    () => new Response(null, { status: 503 }), () => metadata(value));
  screen.elements.start.value = today();
  const submit = () => screen.listeners.submit({ preventDefault() {} });
  await submit();
  Date.now.mock.mockImplementation(() => now + 1000);
  value = "2".repeat(32);
  await submit();
  for (const field of [screen.elements.consent, screen.elements.transfer]) {
    assert.equal(field.checked, false);
    field.checked = true;
    screen.listeners.input({ target: field });
  }
  assert.equal(screen.elements.start.min, today(-1));
  screen.listeners.input({ target: screen.elements.title });
  assert.equal(screen.elements.start.min, today());
});

test("stopping before a decision or initial claim prevents new mail", async t => {
  for (const stage of ["UPDATE applications SET state=", "SET state='sending'"]) {
    const f = await fixture(t);
    const { env, mail, call } = f;
    const { row, restrict, notices } = restrictionCase(f);
    const { id } = await (await send(application(), env)).json();
    await call("admin/" + id + "/review", "");
    const prepare = env.DB.prepare;
    env.DB.prepare = sql => {
      if (sql.includes(stage)) {
        env.DB.prepare = prepare;
        restrict(row(id), "stopped");
      }
      return prepare(sql);
    };
    const response = await call("admin/" + id + "/reject", "test");
    assert.equal(response.status, stage.startsWith("UPDATE") ? 409 : 404);
    assert.equal(mail.length, 1);
    assert.equal(notices(id).some(n => n.event === "rejected" && n.attempts), false);
  }
});

test("a stale check before KV or an unavailable last read never grants access", async t => {
  const f = await fixture(t);
  const { env, originals, mail, call } = f;
  const { row, restrict, erase } = restrictionCase(f);
  const { id } = await (await send(application(), env)).json();
  const a = row(id);
  const prepare = env.DB.prepare;
  env.DB.prepare = sql => {
    if (sql.startsWith("SELECT restriction")) throw Error("unavailable");
    return prepare(sql);
  };
  assert.equal((await call("status", proof(a.token), null)).status, 503);
  assert.equal((await call("admin/" + id + "/image")).status, 503);
  env.DB.prepare = sql => {
    if (sql.includes("count(*) AS total")) {
      env.DB.prepare = prepare;
      restrict(a, "stopped");
      originals.delete(id);
      erase(a);
    }
    return prepare(sql);
  };
  let puts = 0;
  env.APPLICATIONS.put = () => puts++;
  assert.equal((await send(application({ title: "other" }), env)).status, 409);
  assert.equal(puts, 0);
  assert.equal(mail.length, 1);
});

test("a stopped row still expires naturally and a failed rotation cannot lose the row", async t => {
  const f = await fixture(t);
  const { env, worker, db, originals } = f;
  const { row, restrict, notices, generation } = restrictionCase(f);
  const { id } = await (await send(application(), env)).json();
  const a = row(id);
  restrict(a, "stopped");
  assert.equal(originals.get(id).options.expiration, Math.floor(a.expires / 1000));
  t.mock.method(Date, "now", () => a.expires);
  db.exec("SAVEPOINT unavailable; DELETE FROM intake");
  await assert.rejects(worker.scheduled({}, env));
  assert.equal(row(id).restriction, "stopped");
  assert.equal(notices(id).length, 1);
  db.exec("ROLLBACK TO unavailable");
  await worker.scheduled({}, env);
  assert.equal(row(id), undefined);
  assert.equal(notices(id).length, 0);
  assert.notEqual(generation(), testGeneration);
});

test("a late stop removes stale results from the admin list and feed, keeping other rows", async t => {
  const f = await fixture(t);
  const { env, call } = f;
  const { row, restrict } = restrictionCase(f);
  env.PUBLIC_FEED_ENABLED = "true";
  const entries = [];
  for (const title of ["one", "two"]) {
    const { id } = await (await send(application({ title }), env)).json();
    await call("admin/" + id + "/review", "");
    await call("admin/" + id + "/approve", approval());
    entries.push(row(id));
  }
  const [a, b] = entries;
  const prepare = env.DB.prepare;
  for (const [path, stop, keep] of [["promotions", "publication", b.public_id], ["admin", "stopped", b.id]]) {
    env.DB.prepare = sql => {
      env.DB.prepare = prepare;
      return { bind: (...args) => ({ all: async () => {
        const snapshot = await prepare(sql).bind(...args).all();
        assert.equal(restrict(row(a.id), stop), 1);
        return snapshot;
      } }) };
    };
    const response = await call(path);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).map(item => item.id), [keep]);
  }
});

test("pagehide after a committed POST preserves one receipt across KST midnight and a failed check", async t => {
  const now = Date.parse("2030-01-01T14:59:59Z");
  t.mock.method(Date, "now", () => now);
  const { env, mail, originals, call } = await fixture(t);
  const committed = Promise.withResolvers(), late = Promise.withResolvers();
  t.after(() => late.resolve());
  const receipts = [];
  const codes = [];
  let checks = 0;
  const { elements, ids, listeners } = applicationScreen("true", testPolicy, exampleNotice(),
    withApproval(formScript, exampleNotice()), async (_, options) => {
      const response = await send(application({ start: elements.start.value, end: elements.end.value,
        confirmation: options.body.get("confirmation"), generation: options.body.get("generation") }), env);
      codes.push(options.body.get("confirmation"));
      receipts.push([response.status, (await response.clone().json()).id]);
      if (receipts.length === 1) {
        committed.resolve();
        await late.promise;
      }
      return response;
    }, () => ++checks === 2 ? new Response(null, { status: 503 }) : metadata());
  const submit = () => listeners.submit({ preventDefault() {} });
  elements.start.value = elements.end.value = today();
  const first = submit();
  await committed.promise;
  listeners.pagehide();
  Date.now.mock.mockImplementation(() => now + 1000);
  listeners.pageshow?.({ persisted: true });
  await submit();
  assert.equal(checks, 1);
  for (const field of [elements.consent, elements.transfer]) {
    assert.equal(field.checked, false);
    field.checked = true;
    listeners.input({ target: field });
  }
  assert.equal(elements.start.min, today(-1));
  await submit();
  assert.equal(receipts.length, 1);
  assert.match(ids.result.textContent, /이전.*확인.*이번.*보내지 않았/);
  late.resolve();
  await first;
  assert.equal(elements.start.min, today(-1));
  assert.doesNotMatch(ids.result.textContent, /접수 번호/);
  await submit();
  const id = receipts[0][1];
  assert.deepEqual(receipts, [[201, id], [200, id]]);
  assert.match(codes[0], /^[a-f0-9]{32}$/);
  assert.equal(codes[0], codes[1]);
  assert.ok(ids.result.textContent.includes("비공개 확인번호 " + codes[0]));
  assert.ok(!mail[0].text.includes(codes[0]));
  const token = mail[0].text.split("#v2.")[1];
  assert.deepEqual(await (await call("status", token + "." + codes[0], null)).json(), { state: "received" });
  assert.ok(ids.result.textContent.includes(id.slice(0, 12)));
  listeners.pagehide();
  assert.ok(!ids.result.textContent.includes(codes[0]));
  assert.ok(!ids.result.textContent.includes(id.slice(0, 12)));
  assert.equal(mail.length, 1);
  assert.equal(originals.size, 1);
  listeners.pageshow?.();
  assert.equal(elements.start.min, today());
});

test("only an unconfirmed POST can retain yesterday's date until an edit", async t => {
  const now = Date.parse("2030-01-01T14:59:59Z");
  let clock;
  t.mock.method(Date, "now", () => clock);
  for (const mode of ["check", "leave", "rejected", "title", "image"]) {
    clock = now;
    let posts = 0;
    const { elements, ids, listeners } = applicationScreen("true", testPolicy, exampleNotice(),
      withApproval(formScript, exampleNotice()), () => {
        posts++;
        return new Response(null, { status: mode === "rejected" ? 429 : 503 });
      }, () => mode === "check" ? new Response(null, { status: 503 }) : metadata());
    elements.start.value = today();
    const request = listeners.submit({ preventDefault() {} });
    if (mode === "leave") listeners.pagehide();
    await request;
    clock += 1000;
    listeners.pageshow?.();
    const edited = mode === "title" || mode === "image";
    if (edited) assert.equal(elements.start.min, today(-1));
    listeners.input({ target: edited ? elements[mode] : elements.consent });
    assert.equal(elements.start.min, today());
    assert.equal(posts, mode === "check" || mode === "leave" ? 0 : 1);
    if (mode === "check") assert.doesNotMatch(ids.result.textContent, /이전/);
  }
});

test("permission read errors settle only the unsent claim and allow explicit recovery", async t => {
  const f = await fixture(t);
  const { env, call, db, remote } = f;
  const { notices } = restrictionCase(f);
  const prepare = env.DB.prepare;
  let supersede = false;
  const unavailable = sql => {
    if (sql.includes("SELECT 1 FROM applications a JOIN notifications")) {
      if (supersede) db.exec("UPDATE notifications SET attempts=attempts+1 WHERE state='sending'");
      throw Error("unavailable");
    }
    return prepare(sql);
  };
  env.DB.prepare = unavailable;
  const response = await send(application(), env);
  assert.equal(response.status, 201);
  const { id } = await response.json();
  const retry = () => call("admin/" + id + "/retry/received", String(notices(id)[0].attempts));
  assert.equal(notices(id)[0].state, "failed");
  assert.equal((await send(application(), env)).status, 200);
  assert.equal(notices(id)[0].attempts, 1);
  assert.equal((await retry()).status, 503);
  assert.equal(notices(id)[0].state, "failed");
  assert.equal(remote.callCount(), 0);
  env.DB.prepare = prepare;
  assert.equal((await retry()).status, 204);
  assert.equal(notices(id)[0].state, "accepted");
  assert.equal(remote.callCount(), 1);
  supersede = true;
  env.DB.prepare = unavailable;
  const next = await (await send(application({ title: "new" }), env)).json();
  assert.equal(notices(next.id)[0].attempts, 2);
  assert.equal(notices(next.id)[0].state, "sending");
  assert.equal(remote.callCount(), 1);
});

test("unknown receipt remains unresolved after a retry rejection or permission read failure", async t => {
  const f = await fixture(t);
  const { env, db, call, remote, originals } = f;
  const { notices, row, restrict, erase } = restrictionCase(f);
  remote.mockImplementationOnce(() => { throw Error("lost"); });
  const { id } = await (await send(application(), env)).json();
  const retry = () => call("admin/" + id + "/retry/received", String(notices(id)[0].attempts));
  for (const status of [429, 422]) {
    remote.mockImplementationOnce(() => new Response(null, { status }));
    assert.equal((await retry()).status, 502);
    assert.equal(notices(id)[0].state, "unknown");
  }
  db.exec("UPDATE notifications SET state='sending', last_attempt=last_attempt-61000");
  const prepare = env.DB.prepare;
  let denied = false;
  env.DB.prepare = sql => {
    if (sql.includes("SELECT 1 FROM applications a JOIN notifications")) {
      if (!denied) throw Error("read failed");
      restrict(row(id), "stopped");
    }
    return prepare(sql);
  };
  assert.equal((await retry()).status, 503);
  assert.equal(notices(id)[0].state, "unknown");
  assert.equal((await send(application(), env)).status, 200);
  denied = true;
  assert.equal((await retry()).status, 404);
  assert.equal(notices(id)[0].state, "unknown");
  assert.equal(remote.callCount(), 3);
  originals.delete(id);
  assert.equal(erase(row(id)), 0);
});

for (const fault of ["missing generation", "invalid generation", "blob generation", "nul generation", "missing trigger", "inert trigger"]) {
  test("expiry isolates ordinary rows from " + fault, async t => {
    const f = await fixture(t);
    const { env, db, call, worker } = f;
    const { row, restrict, notices, generation, erase } = restrictionCase(f);
    const ids = [];
    for (const title of ["A", "B", "C"]) ids.push((await (await send(application({ title }), env)).json()).id);
    const [a, b, c] = ids;
    restrict(row(a), "stopped");
    restrict(row(b), "publication");
    const deadline = row(c).expires;
    t.mock.method(Date, "now", () => deadline);
    db.exec("SAVEPOINT valid");
    if (fault === "missing generation") db.exec("DELETE FROM intake");
    else if (fault.endsWith("generation")) {
      const value = fault === "blob generation" ? Buffer.from(testGeneration)
        : fault === "nul generation" ? testGeneration + "\0x" : "bad";
      db.exec("PRAGMA ignore_check_constraints=ON");
      db.prepare("UPDATE intake SET generation=?").run(value);
      db.exec("PRAGMA ignore_check_constraints=OFF");
    } else db.exec("DROP TRIGGER rotate_intake");
    if (fault === "inert trigger") db.exec("CREATE TRIGGER rotate_intake AFTER DELETE ON applications BEGIN SELECT 1; END");
    f.originals.delete(a);
    assert.equal(erase(row(a)), 0);
    await assert.rejects(worker.scheduled({}, env));
    assert.equal(row(a).restriction, "stopped");
    assert.equal(notices(a).length, 1);
    for (const id of [b, c]) {
      assert.equal(row(id), undefined);
      assert.equal(notices(id).length, 0);
    }
    assert.equal((await call("intake")).status, 503);
    db.exec("ROLLBACK TO valid");
    await worker.scheduled({}, env);
    assert.notEqual(generation(), testGeneration);
    assert.ok(ids.every(id => !row(id) && !notices(id).length));
  });
}

test("rolling email quota releases just one slot on full stop, not on publication restriction or later erasure", async t => {
  const f = await fixture(t);
  const { env, originals, mail, db, call } = f;
  const { row, restrict, notices, generation, erase } = restrictionCase(f);
  const submit = title => send(application({ title, generation: generation() }), env);
  const a = await (await submit("A")).json();
  const b = await (await submit("B")).json();
  const delayed = await delayInsert(env, { title: "C" });
  const c = await (await submit("C")).json();
  const previous = notices(b.id);
  assert.equal((await submit("D")).status, 429);
  assert.equal(restrict(row(c.id), "publication"), 1);
  assert.equal((await submit("D")).status, 429);
  assert.deepEqual(await (await submit("C")).json(), c);
  assert.equal(restrict(row(c.id), "stopped"), 1);
  assert.equal(await delayed(), undefined);
  const stopped = await submit("C");
  assert.equal(stopped.status, 409);
  assert.equal(await stopped.text(), "");
  assert.equal((await call("status", proof(row(c.id).token), null)).status, 404);
  assert.deepEqual(await (await submit("A")).json(), a);
  assert.equal(mail.length, 3);
  // Both distinct applications must get past the preliminary quota check.
  const put = env.APPLICATIONS.put;
  const uploaded = Promise.withResolvers();
  let uploads = 0;
  env.APPLICATIONS.put = async (...args) => {
    put(...args);
    if (++uploads === 2) uploaded.resolve();
    await uploaded.promise;
  };
  const results = await Promise.all([submit("D"), submit("E")]);
  env.APPLICATIONS.put = put;
  assert.equal(uploads, 2);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 429]);
  const winner = results.findIndex(r => r.status === 201);
  const receipt = await results[winner].json();
  assert.deepEqual(await results[1 - winner].json(), { limit: "email" });
  assert.equal(db.prepare("SELECT count(*) AS n FROM applications").get().n, 4);
  assert.equal((await submit("F")).status, 429);
  originals.delete(c.id);
  assert.equal(erase(row(c.id)), 1);
  assert.equal((await send(application({ title: "C" }), env)).status, 409);
  assert.deepEqual(await (await submit("B")).json(), b);
  assert.deepEqual(notices(b.id), previous);
  assert.deepEqual(await (await submit(["D", "E"][winner])).json(), receipt);
  assert.equal((await submit("F")).status, 429);
  assert.equal(mail.length, 4);
  // The timed-out attempt has a separate unconfirmed original until its TTL.
  assert.equal(originals.size, 4);
});

test("lost acceptance write survives a rejected retry and a superseded claim", async t => {
  const f = await fixture(t);
  const { env, db, remote, call } = f;
  const { notices } = restrictionCase(f);
  const prepare = env.DB.prepare;
  env.DB.prepare = sql => {
    if (sql.includes("SET state=?, provider_id=")) throw Error("write failed");
    return prepare(sql);
  };
  const { id } = await (await send(application(), env)).json();
  assert.equal(notices(id)[0].state, "sending");
  assert.equal(remote.callCount(), 1);
  env.DB.prepare = prepare;
  db.exec("UPDATE notifications SET last_attempt=last_attempt-61000");
  const retry = () => call("admin/" + id + "/retry/received", String(notices(id)[0].attempts));
  remote.mockImplementationOnce(() => new Response(null, { status: 429 }));
  assert.equal((await retry()).status, 502);
  assert.equal(notices(id)[0].state, "unknown");
  env.DB.prepare = sql => {
    if (sql.includes("SET state='sending'")) db.exec("UPDATE notifications SET attempts=attempts+1");
    return prepare(sql);
  };
  assert.equal((await retry()).status, 409);
  assert.equal(remote.callCount(), 2);
  assert.equal(notices(id)[0].state, "unknown");
});

test("lost insert response during another application's expiry needs consent and recovers one receipt", async t => {
  const f = await fixture(t);
  const { env, worker, db, originals, mail } = f;
  const { row, notices, restrict, generation } = restrictionCase(f);
  const midnight = Date.parse("2030-01-01T15:00:00Z");
  let clock = midnight - 30 * day;
  t.mock.method(Date, "now", () => clock);
  const other = await (await send(application({ title: "other" }), env)).json();
  restrict(row(other.id), "stopped");
  clock = midnight - 1000;
  const prepare = env.DB.prepare;
  let stored;
  env.DB.prepare = sql => {
    if (!sql.includes("INSERT INTO applications")) return prepare(sql);
    return { bind: (...args) => ({ first: async () => {
      env.DB.prepare = prepare;
      stored = await prepare(sql).bind(...args).first();
      clock = midnight;
      await worker.scheduled({}, env);
      originals.delete(other.id); // simulate the unrelated KV expiration
      throw Error("response lost");
    } }) };
  };
  const attempts = [];
  let checks = 0;
  const { elements, listeners, ids } = applicationScreen("true", testPolicy, exampleNotice(),
    withApproval(formScript, exampleNotice()), async (_, options) => {
      const response = await send(application({ start: elements.start.value, end: elements.end.value,
        confirmation: options.body.get("confirmation"), generation: options.body.get("generation"), image: options.body.get("image") }), env);
      attempts.push([response.status, await response.clone().text()]);
      return response;
    }, () => [2, 3].includes(++checks) ? new Response(null, { status: 503 }) : metadata(generation()));
  elements.start.value = elements.end.value = today();
  const file = application().get("image");
  elements.image.files = [file];
  const submit = () => listeners.submit({ preventDefault() {} });
  await submit();
  assert.equal(row(other.id), undefined);
  assert.notEqual(generation(), testGeneration);
  assert.equal(notices(stored.id)[0].state, "pending");
  assert.deepEqual(attempts, [[503, '{"reconfirm":true}']]);
  assert.match(ids.result.textContent, /^이번 신청.*확인.*다시 동의/);
  assert.equal(elements.consent.checked || elements.transfer.checked, false);
  await submit();
  assert.equal(checks, 1);
  for (const field of [elements.consent, elements.transfer]) {
    field.checked = true;
    listeners.input({ target: field });
  }
  for (let i = 0; i < 2; i++) {
    await submit();
    assert.equal(elements.start.min, today(-1));
    assert.equal(elements.image.files[0], file);
    assert.match(ids.result.textContent, /이전.*확인.*이번.*보내지 않았/);
    assert.equal(attempts.length, 1);
  }
  assert.equal(mail.length, 1);
  await submit();
  assert.deepEqual(attempts[1], [200, JSON.stringify({ id: stored.id })]);
  assert.equal(attempts.length, 2);
  assert.equal(checks, 4);
  assert.match(ids.result.textContent, /이미 접수/);
  assert.doesNotMatch(ids.result.textContent, /이전 신청/);
  assert.deepEqual([...originals.keys()], [stored.id]);
  assert.equal(db.prepare("SELECT count(*) n FROM applications").get().n, 1);
  assert.equal(notices(stored.id)[0].attempts, 1);
  assert.equal(mail.length, 2); // one per application, including the expired one
  assert.equal((await send(application({ start: today(-1), generation: generation(), title: "new" }), env)).status, 400);
});

test("editing after an uncertain submission preserves the warning through checks and a separate receipt", async () => {
  for (const field of ["title", "image"]) {
    const statuses = [503, 409, 429, 201];
    const codes = [];
    let checks = 0;
    const { elements, listeners, ids } = applicationScreen("true", testPolicy, exampleNotice(),
      withApproval(formScript, exampleNotice()), (_, options) => {
        codes.push(options.body.get("confirmation"));
        const status = statuses.shift();
        return status === 201 ? Response.json({ id: "b".repeat(64) }, { status }) : new Response(null, { status });
      }, () => {
        checks++;
        if (checks === 2) throw Error("offline");
        return metadata(checks >= 3 ? "2".repeat(32) : testGeneration);
      });
    const submit = () => listeners.submit({ preventDefault() {} });
    elements.start.value = today();
    await submit();
    for (const value of ["changed", ""]) {
      if (field === "image") elements.image.files = value ? [application().get("image")] : [];
      else elements.title.value = value;
      listeners.input({ target: elements[field] });
      assert.match(ids.result.textContent, /이전 신청.*확인.*별도/);
    }
    await submit();
    assert.match(ids.result.textContent, /이전 신청.*확인.*이번.*보내지 않았/);
    for (const count of [3, 4]) {
      await submit();
      assert.equal(elements.consent.checked || elements.transfer.checked, false);
      assert.match(ids.result.textContent, /이전 신청.*확인.*다시 동의/);
      await submit();
      assert.equal(checks, count);
      elements.consent.checked = elements.transfer.checked = true;
    }
    await submit();
    assert.match(ids.result.textContent, /이전 신청.*확인.*1분/);
    await submit();
    assert.match(ids.result.textContent, /이전 신청.*확인.*이번.*접수 번호 b{12}/);
    assert.equal(checks, 6);
    assert.equal(statuses.length, 0);
    assert.notEqual(codes[0], codes.at(-1));
    assert.ok(!ids.result.textContent.includes(codes[0]));
    assert.ok(ids.result.textContent.includes(codes.at(-1)));
  }
});

test("a delayed insert fenced by rotation cannot recover a different application or admit a past date", async t => {
  const f = await fixture(t);
  const { env, db, mail, originals, worker } = f;
  const { row, restrict, generation } = restrictionCase(f);
  const midnight = Date.parse("2030-01-01T15:00:00Z");
  let clock = midnight - 30 * day;
  t.mock.method(Date, "now", () => clock);
  const { id } = await (await send(application({ title: "old" }), env)).json();
  restrict(row(id), "stopped");
  clock = midnight - 1000;
  const other = await (await send(application({ title: "other" }), env)).json();
  const fields = { start: today(), end: today() };
  const prepare = env.DB.prepare;
  let commit;
  env.DB.prepare = sql => {
    if (!sql.includes("INSERT INTO applications")) return prepare(sql);
    return { bind: (...args) => ({ first: async () => {
      env.DB.prepare = prepare;
      commit = () => prepare(sql).bind(...args).first();
      clock = midnight;
      await worker.scheduled({}, env);
      originals.delete(id);
      throw Error("timeout");
    } }) };
  };
  const lost = await send(application(fields), env);
  assert.equal(lost.status, 503);
  assert.deepEqual(await lost.json(), { reconfirm: true });
  assert.equal(await commit(), undefined);
  assert.equal((await send(application(fields), env)).status, 409);
  assert.equal((await send(application({ ...fields, generation: generation() }), env)).status, 400);
  assert.equal(db.prepare("SELECT count(*) n FROM applications").get().n, 1);
  assert.ok(row(other.id) && originals.has(other.id));
  assert.equal(originals.size, 2); // The unconfirmed candidate retains its original TTL.
  assert.equal(mail.length, 2);
});

test("POST conflict after storage and mail acceptance discloses neither a decision nor a receipt", async t => {
  const f = await fixture(t);
  const { env, db, originals, remote } = f;
  const { row, notices, restrict } = restrictionCase(f);
  const started = Promise.withResolvers(), accepted = Promise.withResolvers();
  remote.mockImplementationOnce(() => { started.resolve(); return accepted.promise; });
  let status, checks = 0, posts = 0;
  const { elements, ids, listeners } = applicationScreen("true", testPolicy, exampleNotice(),
    withApproval(formScript, exampleNotice()), async () => {
      posts++;
      const response = await send(application(), env);
      status = response.status;
      return response;
    }, () => ++checks === 1 ? metadata() : new Response(null, { status: 429 }));
  elements.start.value = today();
  const request = listeners.submit({ preventDefault() {} });
  await started.promise;
  const { id } = db.prepare("SELECT id FROM applications").get();
  assert.equal(restrict(row(id), "stopped"), 1);
  accepted.resolve(Response.json({ id: "accepted" }));
  await request;
  assert.equal(status, 409);
  assert.deepEqual([...originals.keys()], [id]);
  assert.equal(notices(id)[0].state, "accepted");
  assert.equal(remote.callCount(), 1);
  assert.equal(elements.consent.checked || elements.transfer.checked, false);
  assert.match(ids.result.textContent, /접수 여부.*확인.*다시 동의/);
  assert.doesNotMatch(ids.result.textContent, /접수되지|미접수|보내지 않았|접수 번호|정지|다시 보내/);
  assert.ok(!ids.result.textContent.includes(id.slice(0, 12)));
  elements.consent.checked = elements.transfer.checked = true;
  await listeners.submit({ preventDefault() {} });
  assert.match(ids.result.textContent, /이전 신청.*확인.*한도.*보내지 않았/);
  assert.equal(checks, 2);
  assert.equal(posts, 1);
  assert.equal(remote.callCount(), 1);
});

for (const previous of [false, true]) {
  test("leaving after POST 429 headers retains the limit with prior uncertainty " + previous, async t => {
    const now = Date.parse("2030-01-01T14:59:59Z");
    t.mock.method(Date, "now", () => now);
    const body = Promise.withResolvers(), reading = Promise.withResolvers();
    t.after(() => body.resolve(""));
    let posts = 0;
    const { elements, ids, listeners } = applicationScreen("true", testPolicy, exampleNotice(),
      withApproval(formScript, exampleNotice()), () => {
        if (++posts === 1 && previous) throw Error("lost");
        const reply = new Response(null, { status: 429 });
        reply.json = reply.text = () => { reading.resolve(); return body.promise; };
        return reply;
      });
    elements.start.value = today();
    const submit = () => listeners.submit({ preventDefault() {} });
    if (previous) await submit();
    const request = submit();
    await reading.promise;
    listeners.pagehide();
    Date.now.mock.mockImplementation(() => now + 1000);
    listeners.pageshow({ persisted: true });
    assert.equal(posts, previous ? 2 : 1);
    assert.equal(elements.start.min, previous ? today(-1) : today());
    assert.equal(elements.consent.checked || elements.transfer.checked, false);
    assert.equal(ids.result.textContent.includes("이전 신청"), previous);
    assert.match(ids.result.textContent, /한도.*접수되지/);
    assert.doesNotMatch(ids.result.textContent, /보내지 않았|1분|24시간/);
    elements.title.value = "edit";
    listeners.input({ target: elements.title });
    const message = ids.result.textContent;
    body.resolve('{"limit":"email"}');
    await request;
    assert.equal(ids.result.textContent, message);
  });
}

test("only checks can report no submission and only valid receipts can confirm one", async () => {
  for (const status of [409, 429, 503]) {
    let posts = 0;
    const { listeners, ids } = applicationScreen("true", testPolicy, exampleNotice(),
      withApproval(formScript, exampleNotice()), () => posts++, () => new Response(null, { status }));
    await listeners.submit({ preventDefault() {} });
    assert.equal(posts, 0);
    assert.match(ids.result.textContent, /신청서를 보내지 않았/);
    assert.doesNotMatch(ids.result.textContent, /이전 신청/);
    if (status === 429) assert.match(ids.result.textContent, /한도/);
  }
  for (const status of [200, 201, 400, 409, 413, 415, 429, 503]) {
    const { listeners, ids } = applicationScreen("true", testPolicy, exampleNotice(),
      withApproval(formScript, exampleNotice()), () => new Response("{", { status }));
    await listeners.submit({ preventDefault() {} });
    const message = ids.result.textContent;
    assert.doesNotMatch(message, /보내지 않았|접수 번호|접수했습니다|이미 접수/);
    if (status === 429) {
      assert.match(message, /한도.*접수되지/);
      assert.doesNotMatch(message, /1분|24시간/);
    } else if ([400, 413, 415].includes(status)) assert.match(message, /입력한/);
    else assert.match(message, /접수 여부.*확인/);
    listeners.pagehide();
    listeners.pageshow({ persisted: true });
    assert.equal(ids.result.textContent, message);
  }
});

test("a late receipt cannot replace a newer check failure after leaving during JSON parsing", async () => {
  const reading = Promise.withResolvers(), late = Promise.withResolvers();
  let posts = 0, checks = 0;
  const { listeners, elements, ids } = applicationScreen("true", testPolicy, exampleNotice(),
    withApproval(formScript, exampleNotice()), () => {
      posts++;
      return { status: 201, json() { reading.resolve(); return late.promise; } };
    }, () => ++checks === 1 ? metadata() : new Response(null, { status: 429 }));
  elements.start.value = today();
  const submit = () => listeners.submit({ preventDefault() {} });
  const first = submit();
  await reading.promise;
  listeners.pagehide();
  listeners.pageshow({ persisted: true });
  const interrupted = ids.result.textContent;
  elements.consent.checked = elements.transfer.checked = true;
  await submit();
  const latest = ids.result.textContent;
  late.resolve({ id: "a".repeat(64) });
  await first;
  assert.match(interrupted, /접수 여부.*확인/);
  assert.doesNotMatch(interrupted, /보내지 않았|접수 번호/);
  assert.match(latest, /이전 신청.*확인.*한도.*보내지 않았/);
  assert.equal(ids.result.textContent, latest);
  assert.equal(checks, 2);
  assert.equal(posts, 1);
});

test("an initial POST conflict survives checks and edits without granting a past date", async t => {
  const now = Date.parse("2030-01-01T14:59:59Z");
  t.mock.method(Date, "now", () => now);
  for (const field of ["title", "image"]) {
    Date.now.mock.mockImplementation(() => now);
    let checks = 0;
    const statuses = [409, 429, 400, 201];
    const { elements, listeners, ids } = applicationScreen("true", testPolicy, exampleNotice(),
      withApproval(formScript, exampleNotice()), () => {
        const status = statuses.shift();
        return status === 201 ? Response.json({ id: "c".repeat(64) }, { status }) : new Response(null, { status });
      }, () => {
        if (++checks === 2) return new Response(null, { status: 429 });
        if (checks === 3) throw Error("offline");
        return metadata(checks >= 5 ? "2".repeat(32) : testGeneration);
      });
    const submit = () => listeners.submit({ preventDefault() {} });
    elements.start.value = today();
    await submit();
    await submit();
    assert.equal(checks, 1);
    elements.consent.checked = elements.transfer.checked = true;
    for (let i = 0; i < 2; i++) {
      await submit();
      assert.match(ids.result.textContent, /이전 신청.*확인.*보내지 않았/);
    }
    await submit();
    assert.match(ids.result.textContent, /이전 신청.*확인.*한도/);
    Date.now.mock.mockImplementation(() => now + 1000);
    listeners.pagehide();
    listeners.pageshow({ persisted: true });
    assert.equal(elements.start.min, today());
    assert.equal(elements.start.value, today(-1));
    for (const value of ["changed", ""]) {
      if (field === "image") elements.image.files = value ? [application().get("image")] : [];
      else elements.title.value = value;
      listeners.input({ target: elements[field] });
      assert.match(ids.result.textContent, /이전 신청.*확인.*별도/);
    }
    elements.start.value = today();
    listeners.input({ target: elements.start });
    elements.consent.checked = elements.transfer.checked = true;
    await submit();
    assert.equal(elements.consent.checked || elements.transfer.checked, false);
    assert.match(ids.result.textContent, /이전 신청.*별도.*다시 동의/);
    elements.consent.checked = elements.transfer.checked = true;
    await submit();
    assert.match(ids.result.textContent, /이전 신청.*별도.*입력한/);
    await submit();
    assert.match(ids.result.textContent, /이전 신청.*확인.*이번.*접수 번호 c{12} /);
    assert.equal(checks, 7);
    assert.equal(statuses.length, 0);
  }
});

test("only a string receipt confirms an unchanged submission after a conflict", async () => {
  const id = "a".repeat(64);
  for (const status of [200, 201]) {
    const invalid = [[id], undefined, null, "", 123, {}, id.slice(1), id + "0", id.toUpperCase()];
    const receipts = [...invalid, id];
    let posts = 0;
    const { elements, listeners, ids } = applicationScreen("true", testPolicy, exampleNotice(),
      withApproval(formScript, exampleNotice()), () => {
        if (++posts === 1) return new Response(null, { status: 409 });
        return Response.json({ id: receipts.shift() }, { status });
      });
    const submit = () => listeners.submit({ preventDefault() {} });
    elements.start.value = today();
    await submit();
    elements.consent.checked = elements.transfer.checked = true;
    for (const value of invalid) {
      await submit();
      assert.doesNotMatch(ids.result.textContent, /접수 번호|a{12}|접수했습니다|이미 접수/, String(value));
      assert.match(ids.result.textContent, /이전 신청.*확인.*이번 신청.*확인/);
    }
    await submit();
    assert.equal(posts, invalid.length + 2);
    assert.match(ids.result.textContent, /접수 번호 a{12} /);
    assert.doesNotMatch(ids.result.textContent, /이전 신청/);
  }
});

const adminHTML = fs.readFileSync(path.join(__dirname, "../landing/promote/admin/index.html"), "utf8");
const directHTML = adminHTML.replace('<html lang="ko">', '<html lang="ko" data-direct>');

function retryDesk(api, confirmRetry = false, html = directHTML) {
  let confirmations = 0;
  let prompt;
  const window = new EventTarget();
  const element = () => ({
    children: [], append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    contains(button) { return this.children.some(line => line.children.includes(button)); },
    focus() { this.focused = true; }, reset() {}, removeAttribute() {}, setAttribute() {},
    querySelectorAll: () => [], querySelector: () => ({}),
  });
  const fields = {};
  const get = id => html.includes('id="' + id + '"') ? fields[id] ??= element() : null;
  const documentElement = { hasAttribute: name => name === "data-direct" && html.includes('<html lang="ko" data-direct>') };
  get("approve").elements = { start: {}, end: {} };
  get("reject").elements = { reason: { setCustomValidity() {} } };
  require("node:vm").runInNewContext(pageScript("admin"), {
    window, get, api, states: {}, document: { documentElement, createElement: element },
    confirm(message) { prompt = message; confirmations++; return confirmRetry; },
  });
  return {
    get, window, confirmations: () => confirmations, prompt: () => prompt,
    login: () => get("login").onsubmit({ preventDefault() {} }),
    retry: () => get("mail").children.find(line => line.children.length)?.children[0],
  };
}

test("retry controls require a fresh detail after a send or a failed list refresh", async () => {
  for (const failure of [502, 503, "lost", "list", "detail", "unauthorized", "mismatch"]) {
    let posts = 0;
    let failRefresh = false;
    const entry = { id: "a", state: "rejected", expires: Date.now() + day };
    const ui = retryDesk(async (path, body) => {
      if (body !== undefined) {
        posts++;
        if (failure === "lost") throw new Error("lost");
        if (typeof failure === "number") throw failure;
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/image")) throw 404;
      if (path === "admin") {
        if (failRefresh || (posts && failure === "list")) throw 503;
        return Response.json([entry]);
      }
      if (posts && failure === "unauthorized") throw 401;
      if (posts && failure === "detail") throw 503;
      if (posts && failure === "mismatch") return Response.json({ ...entry, id: "b", mail: [] });
      return Response.json({ ...entry, mail: [
        { event: "rejected", state: posts ? "unknown" : "failed", attempts: posts, retry: true },
      ] });
    });
    const { get } = ui;
    ui.login();
    await new Promise(setImmediate);
    get("list").children[0].onclick();
    await new Promise(setImmediate);
    const old = ui.retry();
    old.onclick();
    old.onclick();
    assert.equal(get("mail").children.length, 0);
    await new Promise(setImmediate);
    old.onclick();
    assert.equal(posts, 1);
    assert.equal(ui.retry(), undefined);
    assert.equal(ui.confirmations(), 0);
    assert.equal(get("notice").focused, true);
    if (failure !== "unauthorized") assert.equal(get("desk").inert, false);
    if (failure === "unauthorized") {
      assert.equal(get("desk").hidden, true);
      assert.equal(get("login").hidden, false);
      assert.equal(get("list").children.length + get("facts").children.length, 0);
      assert.match(get("notice").textContent, /다시 발송하지 말고.*로그인/);
    } else if (["list", "detail", "mismatch"].includes(failure)) {
      assert.match(get("notice").textContent, /요청은 수락됐지만.*다시 발송하지 말고/);
    } else {
      assert.match(get("notice").textContent, failure === 502
        ? /수락을 확인하지 못했어요.*발송 이력과 발송사 기록/
        : /처리 결과를 확인할 수 없어요.*다시 발송하기 전에.*발송 이력과 발송사 기록/);
      get("list").children[0].onclick();
      await new Promise(setImmediate);
      const fresh = ui.retry();
      fresh.onclick();
      assert.equal(ui.confirmations(), 1);
      failRefresh = true;
      get("refresh").onclick();
      await new Promise(setImmediate);
      fresh.onclick();
      assert.equal(ui.confirmations(), 1);
      assert.equal(ui.retry(), undefined);
      assert.equal(posts, 1);
    }
  }
});

test("late retry controls cannot replace another application after re-login", async () => {
  const late = Promise.withResolvers();
  const rows = ["a", "b"].map(id => ({ id, title: id, state: "rejected", expires: Date.now() + day }));
  let posts = 0;
  const ui = retryDesk(async (path, body) => {
    if (body !== undefined) { posts++; return late.promise; }
    if (path === "admin") return Response.json(rows);
    if (path.endsWith("/image")) throw 404;
    return Response.json({ ...rows.find(row => path === "admin/" + row.id),
      mail: [{ event: "rejected", attempts: 0, state: "failed", retry: true }] });
  });
  async function select(index) {
    ui.login();
    await new Promise(setImmediate);
    ui.get("list").children[index].onclick();
    await new Promise(setImmediate);
  }
  await select(0);
  const old = ui.retry();
  old.onclick();
  ui.window.dispatchEvent(new Event("pagehide"));
  await select(1);
  const current = ui.retry();
  assert.ok(current);
  late.resolve(new Response(null, { status: 204 }));
  await new Promise(setImmediate);
  old.onclick();
  assert.equal(posts, 1);
  assert.equal(ui.get("title").textContent, "b");
  assert.equal(ui.retry(), current);
});

test("two admin screens can claim only the attempt each actually displayed", async t => {
  const { env, call, remote } = await fixture(t);
  const { id } = await (await send(application(), env)).json();
  const route = "admin/" + id;
  await call(route + "/review", "");
  env.PROMOTIONS_ENABLED = "false";
  assert.equal((await call(route + "/reject", "internal")).status, 204);
  env.PROMOTIONS_ENABLED = "true";
  const before = remote.callCount();
  for (const body of [null, "", "-1", "00", " 0", "0.0", "0\n", "1", "0".repeat(17)]) {
    assert.equal((await call(route + "/retry/rejected", body)).status, 409);
  }
  assert.equal(remote.callCount(), before);

  const posts = [];
  const reading = Promise.withResolvers();
  const release = Promise.withResolvers();
  function screen(delay) {
    return retryDesk(async (path, body) => {
      const response = await call(path, body);
      if (path === route && delay) {
        reading.resolve();
        await release.promise;
      }
      if (body !== undefined) posts.push([body, response.status]);
      if (!response.ok) throw response.status;
      return response;
    }, true);
  }
  async function act(ui, action, focus) {
    const done = Promise.withResolvers();
    ui.get(focus).focus = done.resolve;
    action();
    await done.promise;
  }
  const a = screen(false);
  const b = screen(true);
  const select = ui => act(ui, ui.get("list").children[0].onclick, "title");
  const retry = ui => act(ui, ui.retry().onclick, "notice");
  await act(a, a.login, "filter");
  await act(b, b.login, "filter");
  await select(a);
  const delayed = select(b);
  await reading.promise;
  remote.mockImplementationOnce(() => new Response(null, { status: 422 }));
  await retry(a);
  release.resolve();
  await delayed;
  await retry(b);
  assert.equal(remote.callCount(), before + 1);
  assert.deepEqual(posts, [["0", 502], ["0", 409]]);
  assert.match(b.get("notice").textContent, /새로고침.*발송 이력/);
  assert.equal(a.confirmations() + b.confirmations(), 0);

  await Promise.all([select(a), select(b)]);
  remote.mockImplementationOnce(() => { throw Error("lost"); });
  await retry(b);
  await retry(a);
  assert.deepEqual(posts.slice(2), [["1", 502], ["1", 409]]);
  assert.equal(remote.callCount(), before + 2);
  assert.equal(a.confirmations(), 1);
  assert.equal(b.confirmations(), 1);
  await select(a);
  await act(a, a.retry().onclick, "title");
  assert.equal(a.retry(), undefined);
  assert.deepEqual(posts.at(-1), ["2", 204]);
  assert.equal((await call(route + "/retry/rejected", "3")).status, 409);
  assert.equal(remote.callCount(), before + 3);
});

test("rights desk reads only requests, confirms disposal and clears the reply address on logout", async () => {
  const row = { record_key: "a".repeat(32), kind: "삭제", scope: "잘못 받은 안내 메일의 내 주소", email: "reply@example.org",
    version: "test", consent: 0, transfer: 1,
    received: Date.parse("2026-02-23T15:00:00Z") };
  const calls = [];
  for (const proceed of [false, true]) {
    calls.length = 0;
    const desk = retryDesk(async (path, body) => {
      calls.push([path, body]);
      return body ? new Response(null, { status: 204 }) : Response.json(calls.length === 1
        ? [row, { ...row, record_key: "b".repeat(32) }] : []);
    }, proceed);
    desk.get("login").onsubmit({ preventDefault() {}, submitter: { id: "rights-login" } });
    await new Promise(setImmediate);
    const queue = desk.get("rights-queue");
    assert.equal(desk.get("applications").hidden, true);
    assert.equal(queue.focused, true);
    const label = "2026-02-24 00:00:00.000 (한국 시각) · 이 목록 1번 · aaaaaaaa";
    assert.ok(queue.children[1].textContent.startsWith(label));
    assert.match(queue.children[1].textContent, /접수.*2026-03-05까지 안내 점검.*reply@example.org/);
    assert.match(queue.children[0].textContent, /최초 요구.*함께.*타인 신청/);
    assert.match(queue.children[1].textContent, /삭제.*잘못 받은 안내 메일의 내 주소.*판본 test.*수집·이용 동의 없음.*이번 일본 이전 동의 있음/);
    assert.match(queue.children[2].textContent, /2번 · bbbbbbbb/);
    queue.children[1].children[0].onclick();
    await new Promise(setImmediate);
    assert.equal(desk.confirmations(), 1);
    assert.ok(desk.prompt().startsWith(label));
    for (const value of [row.email, row.record_key, row.kind]) assert.ok(!desk.prompt().includes(value));
    const list = ["admin/rights/0", undefined];
    assert.deepEqual(calls, proceed ? [list, ["admin/rights", row.record_key], list] : [list]);
    if (proceed) assert.equal(queue.children.length, 1);
    desk.window.dispatchEvent(new Event("pagehide"));
    assert.equal(queue.children.length, 0);
  }
});

test("rights navigation never falls back to the application list or silently skips a stale page", async () => {
  assert.doesNotMatch(adminHTML, /data-direct/);
  assert.match(adminHTML, /<button id="rights-login" type="button" [^>]*hidden disabled>/);
  for (const failure of [false, 409, "lost"]) {
    const calls = [];
    const rows = Array.from({ length: 20 }, (_, n) => ({
      record_key: n.toString(16).padStart(32, "0"), kind: "삭제", scope: "전체", email: "a@example.org", received: 1,
    }));
    const desk = retryDesk(async (route, body) => {
      calls.push([route, body]);
      if (calls.length === 1) return Response.json(rows);
      if (failure) throw failure;
      return Response.json([]);
    });
    const button = desk.get("rights-login");
    assert.equal(button.hidden || button.disabled, false);
    desk.get("login").onsubmit({ preventDefault() {}, submitter: { id: "rights-login" } });
    await new Promise(setImmediate);
    const queue = desk.get("rights-queue");
    queue.children.at(-1).onclick();
    await new Promise(setImmediate);
    assert.deepEqual(calls, [["admin/rights/0", undefined], ["admin/rights/next", rows.at(-1).record_key]]);
    const message = failure ? desk.get("notice").textContent : queue.children[0].textContent;
    assert.match(message, /처음부터/);
    assert.equal(queue.children.length, failure ? 0 : 1);
  }
});

test("only the matching direct admin page enables the rights submitter", async () => {
  for (const html of [adminHTML, directHTML.replace('id="rights-queue"', 'id="queue"'), directHTML]) {
    const calls = [];
    const desk = retryDesk(async route => {
      calls.push(route);
      return Response.json([]);
    }, false, html);
    const button = desk.get("rights-login");
    const ready = html === directHTML;
    assert.equal(button.hidden, !ready);
    assert.equal(button.disabled, !ready);
    assert.deepEqual(calls, []);
    desk.get("login").onsubmit({ preventDefault() {}, submitter: { id: "rights-login" } });
    await new Promise(setImmediate);
    assert.deepEqual(calls, ready ? ["admin/rights/0"] : []);
    desk.window.dispatchEvent(new Event("pagehide"));
    if (html !== adminHTML) {
      desk.login();
      await new Promise(setImmediate);
      assert.equal(calls.at(-1), "admin");
      assert.equal(calls.length, ready ? 2 : 1);
      assert.equal(desk.get("filter").focused, true);
    }
  }
});
