const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const LANDING_ROOT = path.join(__dirname, "..", "landing");
const read = (...parts) => fs.readFileSync(path.join(LANDING_ROOT, ...parts), "utf8");

const landing = read("index.html");
const policy = read("privacy", "index.html");

test("landing footer and the options page link to the privacy policy page", () => {
  assert.ok(landing.includes('href="privacy/"'), "푸터가 처리방침으로 연결해야 한다");
  const options = fs.readFileSync(path.join(__dirname, "..", "src", "options.html"), "utf8");
  assert.ok(
    options.includes('href="https://linkhu.nageunelab.com/privacy/"'),
    "설정 화면이 처리방침으로 연결해야 한다",
  );
});

test("privacy policy keeps its thirteen numbered sections and a matching table of contents", () => {
  const headings = [...policy.matchAll(/<h2 id="(p\d+)">(\d+)\. /g)];
  assert.deepEqual(
    headings.map((match) => Number(match[2])),
    Array.from({ length: 13 }, (_, index) => index + 1),
  );
  const tocTargets = [...policy.matchAll(/<li><a href="#(p\d+)">/g)].map((match) => match[1]);
  assert.deepEqual(tocTargets, headings.map((match) => match[1]));
});

// 처리방침이 실제 처리와 어긋나지 않게 묶는다 (스펙 2-2-5). 바깥 호출을 바꾸면 여기서 걸린다.
test("privacy policy names what the landing actually uses", () => {
  const measurementId = landing.match(/gtag\('config', '(G-[A-Z0-9]+)'\)/)[1];
  assert.ok(policy.includes(`_ga_${measurementId.slice(2)}`), "쿠키 이름이 측정 ID와 맞아야 한다");

  const scripts = read("landing.js") + read("theme.js");
  for (const [needle, label] of [
    ["docs.google.com/forms", "Google Forms"],
    ["api.github.com", "GitHub API"],
    ['"themeMode"', "themeMode"],
    ['"linkhu-releases"', "linkhu-releases"],
    ['"linkhu-stars"', "linkhu-stars"],
  ]) {
    assert.ok(scripts.includes(needle), `랜딩이 ${label}을(를) 더는 쓰지 않으면 처리방침을 고친다`);
    assert.ok(policy.includes(label), `처리방침이 ${label}을(를) 밝혀야 한다`);
  }
});

test("both pages carry the copyright line in the footer", () => {
  for (const markup of [landing, policy]) {
    assert.match(markup, /© 2026 <a href="https:\/\/nageunelab\.com\/"[^>]*>Nageune Lab/);
  }
  assert.ok(policy.includes("나그네랩(대표 강경현)"), "처리방침 본문은 운영 명의를 밝혀야 한다");
  assert.ok(policy.includes("mailto:privacy@nageunelab.com"));
});

test("privacy policy page carries no analytics", () => {
  assert.ok(!/googletagmanager|gtag\(/.test(policy));
});
