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

// 문의 알림은 저장소 밖 Apps Script가 Slack으로 보낸다(스펙 7-4-8). 코드로 묶을 수 없어 문구로 고정한다.
test("privacy policy discloses the Slack inquiry alerts without the email address", () => {
  const slackRows = [...policy.matchAll(/<th scope="row">\s*Slack Technologies, LLC[\s\S]*?<\/tr>/g)];
  assert.equal(slackRows.length, 2, "6번 위탁과 7번 국외 이전 표에 한 행씩 있어야 한다");
  const transfer = slackRows[1][0];
  assert.ok(transfer.includes("privacy@slack.com"));
  assert.ok(transfer.includes("미국"));
  assert.ok(transfer.includes("문의 유형과 문의 내용"));
  assert.ok(transfer.includes("이메일 주소는 보내지 않음"));
  assert.ok(transfer.includes("전송일부터 1년"));
});

// 적용일과 가장 최근 변경 이력의 날짜가 같아야 한다(스펙 4-1-5 13번).
test("privacy policy effective date matches the latest change entry", () => {
  const section = policy.slice(policy.indexOf('<h2 id="p13">'));
  const effective = section.match(/이 방침은 (\d{4}년 \d{1,2}월 \d{1,2}일)부터 적용됩니다/)[1];
  const latest = section.match(/<li>\s*(\d{4}년 \d{1,2}월 \d{1,2}일):/)[1];
  assert.equal(effective, latest);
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
