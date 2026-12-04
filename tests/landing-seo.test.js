const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const LANDING_ROOT = path.join(__dirname, "..", "landing");
const SITE = "https://linkhu.nageunelab.com/";
const read = (...parts) => fs.readFileSync(path.join(LANDING_ROOT, ...parts), "utf8");

const landing = read("index.html");
const policy = read("privacy", "index.html");

const count = (markup, pattern) => (markup.match(pattern) || []).length;
const attribute = (markup, pattern) => (markup.match(pattern) || [])[1];

test("landing head carries one canonical and the sharing metadata", () => {
  assert.equal(attribute(landing, /<link rel="canonical" href="([^"]+)">/), SITE);
  assert.equal(count(landing, /<link rel="canonical"/g), 1);
  assert.equal(attribute(landing, /property="og:url" content="([^"]+)"/), SITE);
  assert.equal(attribute(landing, /property="og:site_name" content="([^"]+)"/), "LinKHU");
  assert.equal(attribute(landing, /property="og:locale" content="([^"]+)"/), "ko_KR");
  assert.equal(attribute(landing, /name="twitter:card" content="([^"]+)"/), "summary_large_image");
  // 사업용 계정으로 옮기는 동안 옛 개인 계정 값도 둔다. 이전이 끝나면 옛 값을 뺀다.
  assert.deepEqual(
    [...landing.matchAll(/name="naver-site-verification" content="([^"]+)"/g)].map((match) => match[1]),
    ["7b5ab1b08467d3009441f52cc6244a5cc1f54436", "cbc0685f28b9ef611300941b61e511917fa51058"],
  );

  const image = attribute(landing, /property="og:image" content="([^"]+)"/);
  assert.ok(image.startsWith(SITE), "공유 이미지는 절대 주소여야 한다");
  assert.ok(fs.existsSync(path.join(LANDING_ROOT, image.slice(SITE.length))), "공유 이미지 파일이 있어야 한다");
});

test("privacy policy page has its own title, description, and canonical", () => {
  assert.equal(attribute(policy, /<link rel="canonical" href="([^"]+)">/), `${SITE}privacy/`);
  for (const pattern of [/<title>([^<]+)<\/title>/, /name="description"\s+content="([^"]+)"/]) {
    assert.notEqual(attribute(policy, pattern), attribute(landing, pattern));
  }
});

test("structured data describes the product with what the page shows", () => {
  const data = JSON.parse(attribute(landing, /<script type="application\/ld\+json">([\s\S]*?)<\/script>/));
  assert.equal(data["@type"], "SoftwareApplication");
  assert.equal(data.url, SITE);
  assert.equal(data.applicationCategory, "BrowserApplication");
  assert.deepEqual(data.offers, { "@type": "Offer", price: "0", priceCurrency: "KRW" });
  assert.equal(data.description, attribute(landing, /name="description"\s+content="([^"]+)"/));
  // 화면에 없는 값은 넣지 않는다.
  assert.equal(data.aggregateRating, undefined);
  for (const url of data.sameAs) {
    assert.ok(landing.includes(`href="${url}"`), `${url}이 화면의 링크에도 있어야 한다`);
  }
  assert.equal(data.sameAs.length, 4);
});

test("robots.txt and sitemap.xml point at pages that exist", () => {
  const robots = read("robots.txt");
  assert.match(robots, /^User-agent: \*\nAllow: \/\n/);
  assert.ok(robots.includes(`Sitemap: ${SITE}sitemap.xml`));

  const locations = [...read("sitemap.xml").matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
  assert.deepEqual(locations, [SITE, `${SITE}privacy/`]);
  for (const location of locations) {
    assert.ok(fs.existsSync(path.join(LANDING_ROOT, location.slice(SITE.length), "index.html")));
  }
});

test("IndexNow key file holds its own name", () => {
  const keyFiles = fs.readdirSync(LANDING_ROOT).filter((name) => /^[0-9a-f]{32}\.txt$/.test(name));
  assert.equal(keyFiles.length, 1);
  assert.equal(read(keyFiles[0]), keyFiles[0].replace(".txt", ""));
});
