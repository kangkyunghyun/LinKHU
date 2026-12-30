import { authorized, mailAddress, readBody } from "../workers/promotions.mjs";
import { effective, kinds, purpose, scopes, sections } from "../landing/promote/rights/policy.mjs";

const empty = status => new Response(null, { status });

function valid(data, policy) {
  return data && Object.keys(data).length === 9 && typeof data.id === "string"
    && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(data.id)
    && typeof data.email === "string" && data.email.length <= 254 && mailAddress.test(data.email)
    && kinds.includes(data.kind) && scopes.includes(data.scope)
    && Array.isArray(data.sections) && data.sections.every(section => sections.includes(section))
    && new Set(data.sections).size === data.sections.length && (data.kind === "열람") === !!data.sections.length
    && data.consent === (policy[purpose(data.kind)].consent || policy.connection.consent)
    && data.transfer === true;
}

export async function rights(request, store, peer, limiter, policy, origin) {
  const active = () => effective(policy) && policy.origin === origin;
  if (!active()) return empty(503);
  if (!limiter.limit({ key: request.method + ":" + peer }).success) return empty(429);
  if (request.method === "GET") return Response.json({ generation: store.rightsGeneration(), version: policy.version });
  if (!/^text\/plain(?:;charset=utf-8)?$/i.test(request.headers.get("Content-Type"))) return empty(415);
  const body = await readBody(request, 1024);
  if (!body.ok) return body;
  const data = await body.json().catch(() => null);
  if (!active() || !data || data.version !== policy.version || typeof data.generation !== "string") return empty(409);
  if (!valid(data, policy)) return empty(400);
  return empty(store.receiveRights(data) ? 204 : 409);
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
  const list = path.match(/^\/admin\/rights\/(0|[1-9][0-9]{0,7})$/);
  if (list && request.method === "GET") return store.manageRights(peer, Number(list[1]));
  if (path === "/admin/rights" && request.method === "POST") {
    const body = await readBody(request, 32);
    if (body.ok) {
      const key = await body.text();
      if (/^[a-f0-9]{32}$/.test(key)) return store.manageRights(peer, undefined, key);
    }
  }
  store.invalidInput("rights-request", peer);
  return empty(400);
}
