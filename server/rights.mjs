import { authorized, mailAddress, readBody } from "../workers/promotions.mjs";
import { effective, kinds, purpose, releaseVersion, scopesFor, sections } from "../landing/promote/rights/policy.mjs";

const SQLITE_FULL = 13;
const empty = status => new Response(null, { status });

function valid(data, policy) {
  return data && Object.keys(data).length === 9 && typeof data.id === "string"
    && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(data.id)
    && typeof data.email === "string" && data.email.length <= 254 && mailAddress.test(data.email)
    && kinds.includes(data.kind) && scopesFor(data.kind).includes(data.scope)
    && Array.isArray(data.sections) && data.sections.every(section => sections.includes(section))
    && new Set(data.sections).size === data.sections.length && (data.kind === "열람") === !!data.sections.length
    && data.consent === policy[purpose(data.kind)].consent
    && data.transfer === true;
}

export async function rights(request, store, peer, limiter, policy, origin, enabled) {
  const active = () => enabled() && effective(policy) && policy.origin === origin;
  if (!active()) return empty(503);
  if (!limiter.limit({ key: request.method + ":" + peer }).success) return empty(429);
  if (request.method === "GET") return Response.json({ generation: store.rightsGeneration(), version: await releaseVersion(policy) });
  if (!/^text\/plain(?:;charset=utf-8)?$/i.test(request.headers.get("Content-Type"))) return empty(415);
  const body = await readBody(request, 1024);
  if (!body.ok) return body;
  const data = await body.json().catch(() => null);
  if (!data || data.version !== await releaseVersion(policy) || !active() || typeof data.generation !== "string") return empty(409);
  if (!valid(data, policy)) return empty(400);
  try {
    return empty(store.receiveRights(data) ? 204 : 409);
  } catch (error) {
    // Only an absent request after a completed rollback is a definite storage refusal.
    if (error.errcode === SQLITE_FULL && !store.db.isTransaction
      && !store.db.prepare("SELECT 1 FROM rights_requests WHERE id=?").get(data.id)) return empty(507);
    throw error;
  }
}

export async function manageRights(request, path, env, store, peer, refused) {
  if (!authorized(request, env)) {
    store.deny(peer, 401);
    return empty(401);
  }
  if (refused) {
    store.invalidInput("rights-request", peer);
    return empty(refused);
  }
  if (path === "/admin/rights/0" && request.method === "GET") return store.manageRights(peer, "list");
  if (["/admin/rights", "/admin/rights/next"].includes(path) && request.method === "POST") {
    const body = await readBody(request, 32);
    if (body.ok) {
      const key = await body.text();
      if (/^[a-f0-9]{32}$/.test(key)) return store.manageRights(peer, path.endsWith("/next") ? "list" : "erase", key);
    }
  }
  store.invalidInput("rights-request", peer);
  return empty(400);
}
