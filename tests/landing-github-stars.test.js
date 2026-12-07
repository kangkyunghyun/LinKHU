const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { readStarCount } = require("../landing/landing");

const PROJECT_ROOT = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(PROJECT_ROOT, "landing", file), "utf8");

// 스펙 5-3: 0 이상의 정수만 숫자로 보인다.
test("Star 수는 0 이상의 정수만 받는다", () => {
  assert.equal(readStarCount(0), 0);
  assert.equal(readStarCount(12), 12);
  assert.equal(readStarCount("12"), 12);
  for (const bad of [-1, 1.5, "", " 3", "x", null, undefined, {}]) {
    assert.equal(readStarCount(bad), null, `${JSON.stringify(bad)}는 숫자로 보지 않는다`);
  }
});

function runWithStars({ fetchRepository, cached }) {
  const count = { textContent: "", hidden: true };
  const label = { textContent: "GitHub 저장소(새 창)" };
  const stored = new Map(cached === undefined ? [] : [["linkhu-stars", cached]]);
  const requested = [];
  const context = {
    console,
    window: {
      document: {
        querySelector: (selector) =>
          ({ "[data-github-stars]": count, "[data-github-label]": label })[selector] || null,
        querySelectorAll: () => [],
        addEventListener() {},
      },
      fetch: (url) => {
        requested.push(String(url));
        if (String(url).endsWith("/repos/kangkyunghyun/LinKHU")) return fetchRepository();
        return new Promise(() => {});
      },
      navigator: {},
      sessionStorage: {
        getItem: (key) => stored.get(key) ?? null,
        setItem: (key, value) => stored.set(key, value),
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(read("landing.js"), context, { filename: "landing/landing.js" });
  return new Promise((resolve) =>
    setImmediate(() => resolve({ count, label, stored, requested })),
  );
}

const ok = (body) => () => Promise.resolve({ ok: true, json: () => Promise.resolve(body) });

test("Star 수를 받으면 숫자와 화면 읽기 이름에 넣고 탭 세션에 둔다", async () => {
  const { count, label, stored } = await runWithStars({ fetchRepository: ok({ stargazers_count: 12 }) });
  assert.equal(count.hidden, false);
  assert.equal(count.textContent, "12");
  assert.equal(label.textContent, "GitHub 저장소, Star 12개(새 창)");
  assert.equal(stored.get("linkhu-stars"), "12");
});

test("탭 세션에 Star 수가 있으면 다시 요청하지 않는다", async () => {
  const { count, requested } = await runWithStars({
    cached: "7",
    fetchRepository: ok({ stargazers_count: 99 }),
  });
  assert.equal(count.textContent, "7");
  assert.ok(!requested.some((url) => url.endsWith("/repos/kangkyunghyun/LinKHU")));
});

for (const [name, fetchRepository] of [
  ["요청이 실패하면", () => Promise.reject(new Error("network down"))],
  ["HTTP 오류면", () => Promise.resolve({ ok: false, status: 403 })],
  ["값이 정수가 아니면", ok({ stargazers_count: "many" })],
]) {
  test(`${name} 마크만 남고 이름은 그대로다`, async () => {
    const { count, label, stored } = await runWithStars({ fetchRepository });
    assert.equal(count.hidden, true);
    assert.equal(count.textContent, "");
    assert.equal(label.textContent, "GitHub 저장소(새 창)");
    assert.equal(stored.has("linkhu-stars"), false);
  });
}

test("메뉴 줄 GitHub 버튼은 랜딩에만 Star 수 자리가 있다", () => {
  const landing = read("index.html");
  const policy = read("privacy/index.html");
  for (const markup of [landing, policy]) {
    assert.match(markup, /class="github-button" href="https:\/\/github\.com\/kangkyunghyun\/LinKHU" target="_blank"/);
  }
  assert.ok(landing.includes("data-github-stars"));
  assert.ok(!policy.includes("data-github-stars"), "처리방침 페이지는 Star 수를 싣지 않는다");
  for (const removed of ["직접 검색해 보세요", "개인정보 처리방침에 적어 두었어요", "소스 코드 보기", "GitHub 계정이 없어도"]) {
    assert.ok(!landing.includes(removed), `${removed} 문구는 지웠다`);
  }
});
