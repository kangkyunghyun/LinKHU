import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import promotions, { mailEnabled } from "../workers/promotions.mjs";
export { openStore } from "./store.mjs";

const formOrigin = "https://linkhu.nageunelab.com";
const headers = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'self'; connect-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; object-src 'none'; form-action 'none'; base-uri 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Robots-Tag": "noindex",
  "X-DNS-Prefetch-Control": "off",
};
const types = { html: "text/html; charset=utf-8", png: "image/png", js: "text/javascript", css: "text/css" };
const empty = status => new Response(null, { status, headers });

function pages() {
  const files = new Map();
  for (const name of [
    "theme.js", "landing.css", "assets/linkhu-icon.png",
    "promote/promote.css", "promote/review.js", "promote/review.css",
    "promote/admin/index.html", "promote/admin/admin.js", "promote/status/index.html", "promote/status/status.js",
  ]) {
    const ext = name.split(".").pop();
    let content = readFileSync(new URL("../landing/" + name, import.meta.url), ext === "png" ? null : "utf8");
    if (ext === "html") {
      content = content.replace('<html lang="ko">', '<html lang="ko" data-direct>')
        .replaceAll('href="../../"', 'href="' + formOrigin + '/"');
    }
    files.set("/" + name.replace(/index\.html$/, ""), { content, type: types[ext] });
  }
  return files;
}

function limiter() {
  const counts = new Map();
  let reset;
  return {
    limit({ key }) {
      reset ??= setTimeout(() => {
        counts.clear();
        reset = undefined;
      }, 60000).unref();
      const count = counts.get(key) || 0;
      if (count >= 5 || (!count && counts.size >= 10000)) return { success: false };
      counts.set(key, count + 1);
      return { success: true };
    },
  };
}

export async function createApp(store, config, notice = null) {
  const origin = new URL(config.ORIGIN);
  if (origin.protocol !== "https:" || origin.origin !== config.ORIGIN || !isIP(config.ADMIN_IP)
    || !/^[a-f0-9]{64}$/.test(config.ADMIN_TOKEN)) throw Error("Invalid origin or administrator");
  const env = {
    DB: store.DB, APPLICATIONS: store.APPLICATIONS, RATE_LIMITER: limiter(), timingSafeEqual,
    DIRECT_ORIGIN: origin.origin, ADMIN_TOKEN: config.ADMIN_TOKEN,
    PROMOTIONS_POLICY_DATE: notice?.origin === origin.origin && notice.date === config.PROMOTIONS_POLICY_DATE ? notice.date : undefined,
    PROMOTIONS_ENABLED: config.PROMOTIONS_ENABLED, RESEND_API_KEY: config.RESEND_API_KEY, MAIL_FROM: config.MAIL_FROM,
  };
  if (!mailEnabled(env)) env.PROMOTIONS_ENABLED = "false";
  const files = pages();
  const expire = () => promotions.scheduled(null, env);
  await expire();
  return {
    origin, expire,
    async handle(request, peer) {
      const url = new URL(request.url);
      const path = url.pathname;
      if (!isIP(peer) || url.origin !== origin.origin) return empty(403);
      if (url.search || url.hash) return empty(404);
      if ((path.startsWith("/admin") || path.startsWith("/promote/admin/")) && peer !== config.ADMIN_IP) return empty(403);
      const file = files.get(path);
      if (file && request.method === "GET") return new Response(file.content, { headers: { ...headers, "Content-Type": file.type } });
      if (!["/intake", "/applications", "/status", "/admin"].includes(path) && !path.startsWith("/admin/")) return empty(404);
      const source = request.headers.get("Origin");
      const site = request.headers.get("Sec-Fetch-Site");
      const intake = path === "/intake" || path === "/applications";
      if (intake) {
        if (source !== formOrigin || request.method !== (path === "/intake" ? "GET" : "POST")) return empty(403);
      } else {
        // Same-origin GET can omit Origin. A no-referrer POST can send the literal "null".
        if (request.headers.get("X-LinKHU") !== "1" || !["GET", "POST"].includes(request.method)
          || (site && site !== "same-origin")
          || (source !== origin.origin && !(source === null && request.method === "GET")
            && !(source === "null" && site === "same-origin"))) return empty(403);
      }
      request.headers.set("Origin", origin.origin);
      const result = await promotions.fetch(request, { ...env, peer });
      return new Response(result.body, { status: result.status, headers: {
        ...headers, ...(intake ? { "Access-Control-Allow-Origin": formOrigin, Vary: "Origin" } : {}),
        "Content-Type": result.headers.get("Content-Type") || "application/octet-stream",
      } });
    },
  };
}

export function listener(app) {
  return async (req, res) => {
    try {
      if (req.headers.host !== app.origin.host || !/^\/(?!\/)[a-z0-9./-]*$/.test(req.url)
        || !["GET", "POST"].includes(req.method)) return res.writeHead(400, headers).end();
      if (Number(req.headers["content-length"]) > 2 * 1024 * 1024 + 32768) return res.writeHead(413, headers).end();
      const allowed = new Headers();
      for (const name of ["origin", "sec-fetch-site", "x-linkhu", "authorization", "content-type", "content-length"]) {
        if (req.headers[name] !== undefined) allowed.set(name, req.headers[name]);
      }
      const request = new Request(app.origin.origin + req.url, {
        method: req.method, headers: allowed,
        body: req.method === "POST" ? Readable.toWeb(req) : undefined, duplex: "half",
      });
      const response = await app.handle(request, req.socket.remoteAddress);
      const body = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, Object.fromEntries(response.headers)).end(body);
    } catch {
      if (!res.headersSent) res.writeHead(503, headers);
      res.end();
    } finally {
      req.resume();
    }
  };
}
