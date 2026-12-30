import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIP, isIPv4 } from "node:net";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import promotions, { mailEnabled } from "../workers/promotions.mjs";
import { approvedRights } from "../landing/promote/rights/policy.mjs";
import { manageRights, rights } from "./rights.mjs";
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
    "promote/admin/index.html", "promote/admin/admin.js",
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

// Pin one IPv4 ingress pod. Never infer trust from a subnet or a request header.
export function internalAddress(ip) {
  return isIPv4(ip) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(ip);
}

function clientAddress(ip) {
  if (!isIP(ip) || ip.includes("%")) return;
  if (isIPv4(ip)) {
    if (internalAddress(ip) || /^(?:0|127|169\.254)\./.test(ip)) return;
    return ip;
  }
  const address = new URL("http://[" + ip + "]").hostname.slice(1, -1);
  // Reject mapped addresses, local IPv6 and ambiguous client identities.
  if (/^(?::|f[cd]|fe[89ab]|ff)/.test(address)) return;
  return address;
}

export async function createApp(store, config, notice = null, rightsPolicy = approvedRights) {
  const origin = new URL(config.ORIGIN);
  const adminIP = clientAddress(config.ADMIN_IP);
  if (origin.protocol !== "https:" || origin.origin !== config.ORIGIN || origin.port || !adminIP
    || !/^[a-f0-9]{64}$/.test(config.ADMIN_TOKEN)) throw Error("Invalid origin or administrator");
  if (!store.ensureReady || !store.operator || !store.deny || !store.removeExpired) throw Error("Audit required");
  const env = {
    removeExpired: store.removeExpired, deny: store.deny, ensureReady: store.ensureReady,
    settlementDB: store.DB, failure: store.failure,
    DB: store.DB, APPLICATIONS: store.APPLICATIONS, RATE_LIMITER: limiter(), timingSafeEqual,
    DIRECT_ORIGIN: origin.origin, ADMIN_TOKEN: config.ADMIN_TOKEN,
    PROMOTIONS_POLICY_DATE: notice?.origin === origin.origin && notice.date === config.PROMOTIONS_POLICY_DATE ? notice.date : undefined,
    PROMOTIONS_ENABLED: config.PROMOTIONS_ENABLED, RESEND_API_KEY: config.RESEND_API_KEY, MAIL_FROM: config.MAIL_FROM,
  };
  if (!mailEnabled(env)) env.PROMOTIONS_ENABLED = "false";
  const rightsLimit = limiter();
  let rightsStopped = false;
  const rightsOpen = () => !rightsStopped && config.RIGHTS_ENABLED === "true";
  const files = pages();
  const expire = () => promotions.scheduled(null, env);
  await expire();
  return {
    origin, expire,
    stopRights() { rightsStopped = true; },
    async handle(request, peer, refused = 0) {
      const url = new URL(request.url);
      const path = url.pathname;
      if (!isIP(peer) || url.origin !== origin.origin) return empty(403);
      if (url.search || url.hash) return empty(404);
      function denied() {
        try {
          store.deny(peer, 403);
        } catch {
          return empty(503);
        }
        return empty(403);
      }
      if ((path.startsWith("/admin") || path.startsWith("/promote/admin/")) && peer !== adminIP) return denied();
      const file = files.get(path);
      if (file && request.method === "GET") return new Response(file.content, { headers: { ...headers, "Content-Type": file.type } });
      if (!["/intake", "/applications", "/status", "/rights", "/admin"].includes(path) && !path.startsWith("/admin/")) return empty(404);
      const source = request.headers.get("Origin");
      const site = request.headers.get("Sec-Fetch-Site");
      const fromSite = path === "/rights" || path === "/intake" || path === "/applications" || path === "/status";
      if (fromSite) {
        const methods = path === "/rights" ? ["GET", "POST"] : [path === "/intake" ? "GET" : "POST"];
        if (source !== formOrigin || !methods.includes(request.method)) return empty(403);
      } else {
        // Same-origin GET can omit Origin. A no-referrer POST can send the literal "null".
        if (request.headers.get("X-LinKHU") !== "1" || !["GET", "POST"].includes(request.method)
          || (site && site !== "same-origin")
          || (source !== origin.origin && !(source === null && request.method === "GET")
            && !(source === "null" && site === "same-origin"))) return denied();
      }
      request.headers.set("Origin", origin.origin);
      const operator = (ip, match, work) => store.operator(ip, match, refused ? () => empty(refused) : work);
      let result;
      try {
        store.ensureReady();
        if (fromSite && refused) result = empty(refused);
        else if (path === "/rights") {
          result = await rights(request, store, peer, rightsLimit, rightsPolicy, origin.origin, rightsOpen);
        } else if (path.startsWith("/admin/rights")) result = await manageRights(request, path, env, store, peer, refused);
        else result = await promotions.fetch(request, { ...env, peer, operator });
        store.ensureReady();
      } catch {
        result = empty(503);
      }
      return new Response(result.body, { status: result.status, headers: {
        ...headers, ...(fromSite ? { "Access-Control-Allow-Origin": formOrigin, Vary: "Origin" } : {}),
        "Content-Type": result.headers.get("Content-Type") || "application/octet-stream",
      } });
    },
  };
}

export function listener(app, proxy) {
  if (!internalAddress(proxy)) throw Error("Dedicated ingress required");
  const pending = new Set();
  let stopping = false;
  let busy = false;
  function handle(req, res) {
    if (stopping) return res.writeHead(503, headers).end();
    const work = respond(req, res);
    pending.add(work);
    work.finally(() => pending.delete(work));
  }
  handle.drain = () => {
    stopping = true;
    app.stopRights?.();
    return Promise.allSettled(pending);
  };
  return handle;

  async function respond(req, res) {
    let acquired = false;
    try {
      const h = req.headers;
      if (h.host !== app.origin.host || req.headersDistinct.host.length !== 1
        || !/^\/[a-z0-9.-]+(?:\/[a-z0-9.-]+)*\/?$/.test(req.url) || req.url.includes("/.")
        || !["GET", "POST"].includes(req.method)) return res.writeHead(400, headers).end();
      // Traefik must remove client-supplied forwarding headers and preserve Host.
      if (req.socket.remoteAddress !== proxy || h["x-forwarded-proto"] !== "https"
        || h["x-forwarded-host"] !== app.origin.host || h.forwarded !== undefined
        || (h["x-forwarded-port"] !== undefined && h["x-forwarded-port"] !== "443")) {
        return res.writeHead(403, headers).end();
      }
      const peer = clientAddress(h["x-forwarded-for"]);
      if (!peer || (h["x-real-ip"] !== undefined && clientAddress(h["x-real-ip"]) !== peer)) {
        return res.writeHead(403, headers).end();
      }
      // Reserve before adapting the body. Refusals cannot consume an applicant quota.
      const large = req.url === "/applications" || /^\/admin\/[a-f0-9]{64}\/(approve|image)$/.test(req.url);
      const refused = Number(h["content-length"]) > 2 * 1024 * 1024 + 32768 ? 413 : large && busy ? 503 : 0;
      if (large && !refused) {
        busy = true;
        acquired = true;
      }
      const allowed = new Headers();
      for (const name of ["origin", "sec-fetch-site", "x-linkhu", "authorization", "content-type", "content-length"]) {
        if (req.headers[name] !== undefined) allowed.set(name, req.headers[name]);
      }
      const request = new Request(app.origin.origin + req.url, {
        method: req.method, headers: allowed,
        body: req.method === "POST" && !refused ? Readable.toWeb(req, { strategy: { highWaterMark: 0 } }) : undefined, duplex: "half",
      });
      const response = await app.handle(request, peer, refused);
      const body = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, Object.fromEntries(response.headers)).end(body);
      if (acquired) await finished(res);
    } catch {
      if (!res.headersSent) res.writeHead(503, headers);
      res.end();
    } finally {
      if (acquired) busy = false;
      req.resume();
    }
  }
}
