// The public feed never reads KV or returns a receipt or status token.
const origin = "https://linkhu.nageunelab.com";
const maxFile = 2 * 1024 * 1024;
const maxBody = maxFile + 32 * 1024;
const fields = ["generation", "confirmation", "title", "category", "url", "description", "start", "end", "email",
  "image", "consent", "transfer", "policy"];

const day = 86400000;
const encoder = new TextEncoder();
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const digest = async (bytes) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
const date = (ms = Date.now()) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
export const mailAddress = /^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const headers = {
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Methods": "GET, POST",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Cache-Control": "no-store",
  "Vary": "Origin",
  "X-Content-Type-Options": "nosniff",
};

const publicHeaders = { ...headers, "Access-Control-Allow-Origin": "*" };

function reply(status, body, headersForRoute = headers) {
  return new Response(body ? JSON.stringify(body) : null, {
    status, headers: { ...headersForRoute, "Content-Type": "application/json" },
  });
}

function validDate(text) {
  const time = Date.parse(text);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && Number.isFinite(time)
    && new Date(time).toISOString().startsWith(text);
}

function period(start, end, expires) {
  return typeof start === "string" && typeof end === "string" && validDate(start) && validDate(end)
    && start >= date() && end >= start && end < date(expires);
}

function readFields(data) {
  if ([...data.keys()].length !== fields.length || !fields.every((key) => data.has(key))) return;
  const { image, generation, confirmation, ...entry } = Object.fromEntries(data);
  if (typeof confirmation !== "string" || !/^[a-f0-9]{32}$/.test(confirmation)) return;
  if (!(image instanceof File) || !image.size || image.size > maxFile) return;
  for (const [key, value] of Object.entries(entry)) {
    if (typeof value !== "string" || !value.trim() || /[\x00\u202a-\u202e\u2066-\u2069]/.test(value)
      || (key !== "description" && /[\x01-\x1f\x7f]/.test(value))) return;
    entry[key] = value.trim();
  }
  const { title, category, url, description, start, end, email, consent, transfer } = entry;
  if (consent !== "yes" || transfer !== "yes" || title.length > 16
    || !["동아리", "행사", "학생 제작 서비스", "제휴", "기타"].includes(category)
    || email.length > 254 || !mailAddress.test(email)
    || description.length > 1000 || url.length > 1024 || !/^https:\/\/[^/]/i.test(url)
    || /[\s\\]/.test(url) || !validDate(start) || !validDate(end) || end < start) return;
  const link = new URL(url);
  if (link.username || link.password) return;
  return { title, category, url, description, start, end, email, consent, transfer, image, policy: entry.policy };
}

// 형식과 크기는 본문에서 직접 검사한다. 게시본은 원본을 복사하지 않고 검토 후 재인코딩한다.
function validImage(bytes, type) {
  const view = new DataView(bytes.buffer);
  const fits = (w, h) => w > 0 && w <= 4096 && w === h * 4;
  if (type === "image/png" && bytes.length >= 57
    && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a
    && view.getUint32(8) === 13 && view.getUint32(12) === 0x49484452
    && fits(view.getUint32(16), view.getUint32(20))) {
    let hasData = false;
    for (let pos = 33; pos + 12 <= bytes.length;) {
      const length = view.getUint32(pos);
      const kind = view.getUint32(pos + 4);
      pos += 12 + length;
      if (kind === 0x49444154 && length > 0) hasData = true;
      if (kind === 0x49454e44) return hasData && length === 0 && pos === bytes.length;
    }
  }
  if (type === "image/jpeg" && bytes.length > 16 && view.getUint16(0) === 0xffd8
    && view.getUint16(bytes.length - 2) === 0xffd9) {
    let frame = false;
    for (let pos = 2; pos + 4 <= bytes.length && bytes[pos] === 255;) {
      const marker = bytes[pos + 1];
      const length = view.getUint16(pos + 2);
      if (length < 2 || pos + 2 + length > bytes.length) return false;
      if ([0xc0, 0xc1, 0xc2].includes(marker)) {
        if (length < 11 || !fits(view.getUint16(pos + 7), view.getUint16(pos + 5))) return false;
        frame = true;
      }
      pos += 2 + length;
      if (marker === 0xda) return frame && length >= 8 && pos < bytes.length - 2;
    }
  }
  return false;
}

export async function readBody(request, limit) {
  if (!request.body) return reply(400);
  if (Number(request.headers.get("Content-Length")) > limit) return reply(413);
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      reader.releaseLock();
      return reply(413);
    }
    chunks.push(value);
  }
  return new Response(new Blob(chunks), {
    headers: { "Content-Type": request.headers.get("Content-Type") },
  });
}

async function multipart(request) {
  if (!/^multipart\/form-data;/i.test(request.headers.get("Content-Type"))) return reply(415);
  const body = await readBody(request, maxBody);
  return !body.ok ? body : body.formData().catch(() => reply(400));
}

function stateOf(row, env) {
  if (row.state !== "approved" || date() < row.approved_start) return row.state;
  if (date() > row.approved_end) return "ended";
  return row.restriction === "none" && env.PUBLIC_FEED_ENABLED === "true" && currentPolicy(env, row.policy) ? "live" : "approved";
}

const lease = 60000;
const retryWindow = 23 * 3600000; // Resend keeps the idempotency key for 24 hours.

function currentPolicy(env, policy) {
  return typeof policy === "string" && policy === env.PROMOTIONS_POLICY_DATE && validDate(policy) && policy <= date();
}

export function mailEnabled(env) {
  return env.PROMOTIONS_ENABLED === "true" && currentPolicy(env, env.PROMOTIONS_POLICY_DATE)
    && typeof env.RESEND_API_KEY === "string"
    && /^[!-~]+$/.test(env.RESEND_API_KEY) && typeof env.MAIL_FROM === "string" && mailAddress.test(env.MAIL_FROM);
}

// Read the primary again after delayed work. A missing or unreadable row never grants access.
function available(env, id) {
  return env.DB.prepare(`SELECT restriction FROM applications WHERE id=? AND expires>?
    AND restriction IN ('none','publication')`).bind(id, Date.now()).first();
}

function mailBody(env, row, event) {
  const received = event === "received";
  return JSON.stringify({
    from: env.MAIL_FROM, to: [row.email],
    subject: received ? "[LinKHU] 홍보 신청 접수 안내" : "[LinKHU] 홍보 신청 검토 결과 안내",
    text: [
      received ? "홍보 신청을 받았습니다." : "홍보 신청 검토 결과가 준비됐습니다.",
      "신청하신 분은 아래 안내 페이지에서 접수 완료 화면의 비공개 확인번호를 입력해 주세요. 접수일부터 최대 30일 동안 조회할 수 있으며 더 일찍 종료될 수 있습니다.",
      "잘못 받으셨다면 링크를 열거나 일본 서버에 접속하지 않고 privacy@nageunelab.com으로 알려 주세요. 이 메일이나 링크를 전달하지 마세요.",
      `${origin}/promote/status/#v2.${row.token}`,
    ].join("\n\n"),
  });
}

// An expired lease also covers a crash after Resend accepted a request.
async function notify(env, row, event, expectedAttempts) {
  const retry = expectedAttempts !== undefined;
  if (!mailEnabled(env)) {
    // No provider request. Preserve previous attempts and the entire retry window for unsent mail.
    if (!retry) await env.DB.prepare(`UPDATE notifications SET state='failed'
      WHERE application=? AND event=? AND state='pending'
      AND EXISTS (SELECT 1 FROM applications WHERE id=application AND restriction IN ('none','publication'))`).bind(row.id, event).run();
    return 503;
  }
  const body = mailBody(env, row, event);
  const mailKey = await digest(encoder.encode(JSON.stringify([row.id, event])));
  const payloadHash = await digest(encoder.encode(body));
  // A rejected retry cannot settle a previous request whose response was lost.
  const previous = retry ? await env.DB.prepare("SELECT state FROM notifications WHERE application=? AND event=? AND attempts=?")
    .bind(row.id, event, expectedAttempts).first() : { state: "pending" };
  if (!previous) return 409;
  const rejected = ["sending", "unknown"].includes(previous.state) ? "unknown" : "failed";
  const now = Date.now();
  env.ensureReady?.();
  const claim = await env.DB.prepare(`UPDATE notifications SET state='sending', attempts=attempts+1,
    first_attempt=coalesce(first_attempt, ?), last_attempt=?, payload_hash=?
    WHERE application=? AND event=? AND state=? AND attempts=? AND ((attempts=0 AND first_attempt IS NULL)
      OR (payload_hash=? AND first_attempt>?))
    AND ((?=0 AND payload_hash IS NULL) OR (?=1 AND (state IN ('failed','unknown')
      OR (state='sending' AND last_attempt<=?) OR (state='pending' AND created<=?))))
    AND EXISTS (SELECT 1 FROM applications WHERE id=application AND restriction IN ('none','publication') AND expires>? AND policy=?
      AND (event='received' OR event=applications.state)) RETURNING attempts`)
    .bind(now, now, payloadHash, row.id, event, previous.state, expectedAttempts ?? 0, payloadHash, now - retryWindow, Number(retry), Number(retry),
      now - lease, now - lease, now, env.PROMOTIONS_POLICY_DATE).first();
  if (!claim) return 409;
  let permitted;
  let refusal = 409;
  try {
    permitted = await env.DB.prepare(`SELECT 1 FROM applications a JOIN notifications n ON n.application=a.id
      WHERE a.id=? AND a.restriction IN ('none','publication') AND a.expires>? AND a.policy=?
        AND n.event=? AND (n.event='received' OR n.event=a.state) AND n.state='sending' AND n.attempts=?`)
      .bind(row.id, Date.now(), env.PROMOTIONS_POLICY_DATE, event, claim.attempts).first();
    env.ensureReady?.();
  } catch {
    permitted = false;
    refusal = 503;
  }
  // A committed claim still needs its outcome if the audit store failed mid-flight.
  // Only these conditional updates may finish an existing attempt without a new action.
  async function settle(sql, ...args) {
    try {
      await env.DB.prepare(sql).bind(...args).run();
    } catch (error) {
      if (!env.failure?.aborted || env.DB === env.settlementDB) throw error;
      await env.settlementDB.prepare(sql).bind(...args).run();
    }
  }
  if (!permitted) {
    await settle(`UPDATE notifications SET state=?
      WHERE application=? AND event=? AND state='sending' AND attempts=?`, rejected, row.id, event, claim.attempts);
    return refusal;
  }
  let state = "unknown";
  let providerId = null;
  let conflict = false;
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json",
        "Idempotency-Key": mailKey,
      },
      body,
    });
    if (response.ok) {
      const { id } = await response.json();
      if (typeof id === "string" && id) {
        providerId = id;
        state = "accepted";
      }
    } else if (response.status === 409) {
      conflict = true;
    } else if (response.status < 500 && response.status !== 408) {
      state = rejected;
    }
  } catch {
    // No response is not evidence of a failed submission. Never log the payload.
  }
  await settle(`UPDATE notifications SET state=?, provider_id=?, payload_hash=?
    WHERE application=? AND event=? AND attempts=? AND state='sending'`,
    state, providerId, conflict ? null : payloadHash, row.id, event, claim.attempts);
  if (conflict) return 409;
  return state === "accepted" ? 204 : 502;
}

// KV limits writes to the same key to one per second. If cleanup fails,
// the original expiration still applies. Never renew it or log the key.
async function discardOriginal(store, id) {
  for (let attempt = 0; attempt < 2; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 1100));
    try {
      await store.delete(id);
      return;
    } catch {}
  }
}

// Match sqlite_schema.sql from promotions.sql, including the abort on a missing singleton.
const rotation = `CREATE TRIGGER rotate_intake AFTER DELETE ON applications
WHEN OLD.restriction = 'stopped'
BEGIN
  UPDATE intake SET generation = lower(hex(randomblob(16))) WHERE singleton = 1;
  SELECT CASE WHEN changes() != 1 THEN raise(ABORT, 'missing intake generation') END;
END`;
const readyGeneration = `SELECT generation FROM intake WHERE singleton=1
  AND typeof(generation)='text' AND length(CAST(generation AS BLOB))=32
  AND length(generation)=32 AND generation NOT GLOB '*[^0-9a-f]*'
  AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type='trigger'
  AND tbl_name='applications' AND name='rotate_intake' AND sql=?)`;
const counted = "restriction IN ('none', 'publication')";
const quotaIndex = `CREATE INDEX applications_quota ON applications(email, received)
  WHERE ${counted}`;
const quotaRows = `FROM applications WHERE ${counted} AND email=? AND received>?`;

// Resolve required columns without reading any application or notification data.
async function intakeGeneration(env) {
  const row = await env.DB.prepare(`${readyGeneration}
    AND NOT EXISTS (SELECT policy, restriction, confirmation_hash FROM applications WHERE 0)
    AND NOT EXISTS (SELECT payload_hash FROM notifications WHERE 0)
    AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type='index' AND name='applications_quota' AND sql=?)
    AND NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE name='applications_recipient')
    AND (SELECT count(*) FROM sqlite_schema WHERE type='trigger' AND tbl_name='applications'
      AND name IN ('receipt','decision'))=2`).bind(rotation, quotaIndex).first();
  if (!/^[a-f0-9]{32}$/.test(row?.generation)) throw Error("Intake unavailable");
  return row.generation;
}

async function apply(request, env, ctx) {
  const policy = env.PROMOTIONS_POLICY_DATE;
  if (!mailEnabled(env) || typeof env.ADMIN_TOKEN !== "string" || !/^[a-f0-9]{64}$/.test(env.ADMIN_TOKEN)) return reply(503);
  if (!env.DIRECT_ORIGIN && !["get", "put", "delete"].every(method => typeof env.APPLICATIONS?.[method] === "function")) return reply(503);
  const generation = await intakeGeneration(env);
  if (request.method === "GET") return reply(200, { policy, generation });
  const form = await multipart(request);
  if (form instanceof Response) return form;
  if (form.get("policy") !== policy || form.get("generation") !== generation) return reply(409);
  const received = Date.now();
  const expires = received + 30 * day;
  let data;
  try {
    data = readFields(form);
  } catch {
    return reply(400);
  }
  if (!data) return reply(400);
  const { image, ...entry } = data;
  const bytes = new Uint8Array(await image.arrayBuffer());
  if (!validImage(bytes, image.type)) return reply(415);
  const hash = await digest(bytes);
  const confirmationHash = await digest(encoder.encode(form.get("confirmation")));
  const fingerprint = await digest(encoder.encode(JSON.stringify([entry, hash])));
  const existing = () => env.DB.prepare(`SELECT a.restriction,
    CASE WHEN a.restriction!='stopped' THEN a.confirmation_hash=? END AS matches,
    CASE WHEN a.restriction!='stopped' THEN a.id END AS id,
    CASE WHEN a.restriction!='stopped' THEN a.token END AS token,
    CASE WHEN a.restriction!='stopped' THEN
      (SELECT state='pending' AND attempts=0 AND payload_hash IS NULL
       FROM notifications WHERE application=a.id AND event='received')
    END AS pending
    FROM applications a
    WHERE a.fingerprint=? AND a.policy=? AND a.expires>?`)
    .bind(confirmationHash, fingerprint, policy, Date.now()).first();
  async function receipt({ id, token, pending, restriction, matches }, status = 200) {
    if (!matches || restriction === "stopped" || (status === 200 && await intakeGeneration(env) !== generation)) return reply(409);
    if (pending) {
      await notify(env, { id, token, email: entry.email }, "received").catch(() => {});
    }
    if (!await available(env, id)) return reply(409);
    return reply(status, { id });
  }
  const duplicate = await existing();
  if (duplicate) return receipt(duplicate);
  // A prior write can commit after the first lookup, even across KST midnight.
  if (!period(entry.start, entry.end, expires)) {
    const winner = await existing();
    return winner ? receipt(winner) : reply(400);
  }

  // Avoid storing over-quota files. Recheck in the INSERT to serialize races.
  const quota = await env.DB.prepare(`SELECT count(*) AS total ${quotaRows}`)
    .bind(entry.email, received - day).first();
  const allowed = await env.DB.prepare(`SELECT 1 FROM intake WHERE singleton=1 AND generation=?
    AND NOT EXISTS (SELECT 1 FROM applications WHERE fingerprint=? AND restriction='stopped')`)
    .bind(generation, fingerprint).first();
  if (!allowed) return reply(409);
  if (quota.total >= 3) {
    const winner = await existing();
    return winner ? receipt(winner) : reply(429, { limit: "email" });
  }
  const id = random();
  const token = random();
  // Unique KV keys avoid overwriting a concurrent winner or extending its expiry.
  const discard = () => {
    if (env.DIRECT_ORIGIN) return;
    const cleanup = discardOriginal(env.APPLICATIONS, id);
    return ctx ? ctx.waitUntil(cleanup) : cleanup;
  };
  try {
    if (!env.DIRECT_ORIGIN) await env.APPLICATIONS.put(id, bytes.buffer, { expiration: Math.floor(expires / 1000) });
  } catch {
    // No INSERT was issued for this key, even if KV stored the bytes.
    await discard();
    return reply(503);
  }
  let inserted;
  let failure;
  try {
    const insert = env.DB.prepare(`INSERT INTO applications
      (id, fingerprint, token, received, expires, title, category, url, description, email,
       start, end, consent, transfer, mime, original_hash, policy, confirmation_hash)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE
        (SELECT count(*) ${quotaRows}) < 3
        AND (SELECT generation FROM intake WHERE singleton=1)=?
      ON CONFLICT(fingerprint) DO NOTHING RETURNING id`)
      .bind(id, fingerprint, token, received, expires, entry.title, entry.category, entry.url,
        entry.description, entry.email, entry.start, entry.end, entry.consent, entry.transfer,
        image.type, hash, policy, confirmationHash, entry.email, received - day, generation);
    inserted = env.DIRECT_ORIGIN ? env.APPLICATIONS.save(insert, id, bytes) : await insert.first();
  } catch (error) {
    // SQLite's primary result code 19 and D1's explicit SQLITE_CONSTRAINT
    // indicate a rejection for this INSERT. Unknown errors may still commit.
    const rejected = (error?.code === "ERR_SQLITE_ERROR" && (error.errcode & 255) === 19)
      || /^D1_ERROR: .*: SQLITE_CONSTRAINT(?: \(extended: SQLITE_CONSTRAINT_\w+\))?$/.test(error?.message);
    failure = rejected ? "rejected" : "unknown";
  }
  if (inserted) return receipt({ id, token, pending: true, matches: true }, 201);

  let winner;
  try {
    winner = await existing();
  } finally {
    // Zero rows and explicit rejections are final even if the lookup throws.
    // A timeout can still commit unless another request already won.
    // A stopped match hides its ID and may own this upload after a timeout.
    if (winner?.id ? winner.id !== id : failure !== "unknown") await discard();
  }
  if (await intakeGeneration(env) !== generation) {
    // A lost write response can hide a commit before the rotation.
    return failure === "unknown" ? reply(503, { reconfirm: true }) : reply(409);
  }
  if (winner) return receipt(winner, winner.id === id ? 201 : 200);
  return failure ? reply(503) : reply(429, { limit: "email" });
}

async function status(request, env) {
  if (!currentPolicy(env, env.PROMOTIONS_POLICY_DATE)) return reply(503);
  const body = await readBody(request, 97);
  if (!body.ok) return reply(404);
  const proof = await body.text();
  if (!/^[a-f0-9]{64}\.[a-f0-9]{32}$/.test(proof)) return reply(404);
  const [token, confirmation] = proof.split(".");
  const hash = await digest(encoder.encode(confirmation));
  const row = await env.DB.prepare(`SELECT id, state, policy, approved_start, approved_end
    FROM applications WHERE token=? AND confirmation_hash=? AND expires>?
      AND restriction IN ('none','publication')`).bind(token, hash, Date.now()).first();
  if (!row) return reply(404);
  const current = await available(env, row.id);
  if (!current) return reply(404);
  const result = { state: stateOf({ ...row, ...current }, env) };
  if (row.state === "approved") Object.assign(result, { start: row.approved_start, end: row.approved_end });
  if (row.state === "rejected") result.reason = "게시 기준을 충족하지 않았어요.";
  return reply(200, result);
}

// Only still, 8-bit canvas PNGs fit the public projection. Strip all ancillary
// chunks (including EXIF and text) and bound the inflated scanlines.
async function publication(file, originalHash) {
  if (!(file instanceof File) || file.type !== "image/png" || file.size > 1400000) return;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const view = new DataView(bytes.buffer);
  if (!validImage(bytes, file.type) || ![1088, 1092].includes(view.getUint32(16))
    || bytes[24] !== 8 || ![2, 6].includes(bytes[25]) || bytes[26] || bytes[27] || bytes[28]) return;
  // Both streams fit in the input size, even with many small IDAT chunks.
  const retained = new Uint8Array(bytes.length);
  retained.set(bytes.subarray(0, 33));
  const compressed = new Uint8Array(bytes.length);
  let kept = 33;
  let packed = 0;
  for (let pos = 33; pos < bytes.length;) {
    const length = view.getUint32(pos);
    const kind = view.getUint32(pos + 4);
    if (kind === 0x49444154) {
      compressed.set(bytes.subarray(pos + 8, pos + 8 + length), packed);
      packed += length;
    } else if (kind !== 0x49454e44 && !(kind & 0x20000000)) return;
    if (!(kind & 0x20000000)) {
      retained.set(bytes.subarray(pos, pos + length + 12), kept);
      kept += length + 12;
    }
    pos += length + 12;
  }
  const stride = view.getUint32(16) * (bytes[25] === 6 ? 4 : 3) + 1;
  const size = stride * view.getUint32(20);
  let used = 0;
  const raw = new Blob([compressed.subarray(0, packed)]).stream().pipeThrough(new DecompressionStream("deflate"));
  for await (const chunk of raw) {
    if (used + chunk.length > size) return;
    for (let i = (stride - used % stride) % stride; i < chunk.length; i += stride) {
      if (chunk[i] > 4) return;
    }
    used += chunk.length;
  }
  if (used !== size) return;
  const clean = retained.subarray(0, kept);
  if (await digest(clean) === originalHash || await digest(bytes) === originalHash) return;
  if (typeof clean.toBase64 === "function") return clean.toBase64();
  let binary = "";
  for (let i = 0; i < clean.length; i += 8192) binary += String.fromCharCode(...clean.subarray(i, i + 8192));
  return btoa(binary);
}

export function authorized(request, env) {
  const secret = env.ADMIN_TOKEN;
  const supplied = request.headers.get("Authorization");
  return typeof secret === "string" && /^[a-f0-9]{64}$/.test(secret)
    && /^Bearer [a-f0-9]{64}$/.test(supplied)
    && (env.timingSafeEqual
      ? env.timingSafeEqual(encoder.encode(supplied.slice(7)), encoder.encode(secret))
      : crypto.subtle.timingSafeEqual(encoder.encode(supplied.slice(7)), encoder.encode(secret)));
}

async function detail(env, row) {
  const { results } = await env.DB.prepare(`SELECT event, state, attempts, payload_hash, first_attempt, last_attempt, created
    FROM notifications WHERE application=? ORDER BY created`).bind(row.id).all();
  const now = Date.now();
  const mail = await Promise.all(results.map(async ({ event, state, attempts, payload_hash, first_attempt, last_attempt, created }) => {
    if (state === "sending" && last_attempt <= now - lease) state = "unknown";
    if (state === "pending" && created <= now - lease) state = "failed";
    const retry = currentPolicy(env, row.policy)
      && (event === "received" || event === row.state) && ["failed", "unknown"].includes(state)
      && (first_attempt === null || first_attempt > now - retryWindow)
      && (!attempts || payload_hash === await digest(encoder.encode(mailBody(env, row, event))));
    return { event, state, attempts, retry };
  }));
  const current = await available(env, row.id);
  if (!current) return reply(404);
  const { token, original_hash, policy, ...visible } = row;
  visible.policyCurrent = currentPolicy(env, policy);
  return reply(200, { ...visible, state: stateOf({ ...row, ...current }, env), mail });
}

async function admin(request, env, match) {
  if (!authorized(request, env)) {
    env.deny?.(env.peer, 401);
    return reply(401);
  }
  if (env.operator) return env.operator(env.peer, match, context => manage(request, { ...env, ...context }, match));
  return manage(request, env, match);
}

async function manage(request, env, match) {
  const [, id, action, retry] = match;
  const read = !action || action === "image";
  if (request.method !== (read ? "GET" : "POST")) return reply(405);
  const db = env.DB;
  if (!id) {
    const { results } = await db.prepare(`SELECT id, received, title, category, state, policy, approved_start, approved_end
      FROM applications WHERE expires>? AND restriction IN ('none','publication') ORDER BY received DESC`).bind(Date.now()).all();
    const { results: current } = await db.prepare(`SELECT id, restriction FROM applications
      WHERE expires>? AND restriction IN ('none','publication')`).bind(Date.now()).all();
    const allowed = new Map(current.map(row => [row.id, row.restriction]));
    const visibleRows = results.filter(row => allowed.has(row.id));
    env.recordList?.(visibleRows.map(row => row.id));
    return reply(200, visibleRows.map((row) => {
      const { policy, ...visible } = row;
      return { ...visible, state: stateOf({ ...row, restriction: allowed.get(row.id) }, env) };
    }));
  }
  const row = await db.prepare(`SELECT id, received, expires, title, category, url, description, email,
    start, end, approved_start, approved_end, state, reason, mime, original_hash, token, policy
    FROM applications WHERE id=? AND expires>? AND restriction IN ('none','publication')`).bind(id, Date.now()).first();
  if (!row) return reply(404);
  if (!action) return detail(env, row);
  if (action === "image") {
    const image = await env.APPLICATIONS.get(id, "arrayBuffer");
    return image && await available(env, id) ? new Response(image, { headers: { ...headers, "Content-Type": row.mime } }) : reply(404);
  }
  if (action !== "withdraw" && !currentPolicy(env, row.policy)) return reply(409);
  if (retry) {
    const body = await readBody(request, 16);
    if (!body.ok) return reply(409);
    const text = await body.text();
    const attempts = Number(text);
    if (!Number.isSafeInteger(attempts) || attempts < 0 || String(attempts) !== text) return reply(409);
    const status = await notify(env, row, retry, attempts);
    return reply(await available(env, id) ? status : 404);
  }

  const next = { review: "reviewing", approve: "approved", reject: "rejected", withdraw: "withdrawn" }[action];
  const expected = action === "review" ? "received" : action === "withdraw" ? "approved" : "reviewing";
  if (row.state !== expected || stateOf(row, env) === "ended") return reply(409);
  let image = null;
  let publicId = null;
  if (action === "approve") {
    const form = await multipart(request);
    if (form instanceof Response) return form;
    if ([...form.keys()].length !== 3 || !form.has("start") || !form.has("end")) return reply(400);
    image = await publication(form.get("image"), row.original_hash).catch(() => null);
    if (!image) return reply(415);
    if (!period(form.get("start"), form.get("end"), row.expires)) return reply(400);
    row.approved_start = form.get("start");
    row.approved_end = form.get("end");
    publicId = "p-" + random().slice(0, 32);
  }
  if (action === "reject") {
    const body = await readBody(request, 2048);
    if (!body.ok) return body;
    const reason = (await body.text()).trim();
    if (!reason || reason.length > 300 || /[\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(reason)) return reply(400);
    row.reason = reason;
  }
  const changed = await db.prepare(`UPDATE applications SET state=?, approved_start=?, approved_end=?,
    reason=?, public_id=?, publication=? WHERE id=? AND state=? AND expires>? AND restriction IN ('none','publication')
    AND (state='approved' OR policy=?)
    AND (state!='approved' OR approved_end>=date('now', '+9 hours')) RETURNING id`)
    .bind(next, row.approved_start, row.approved_end, row.reason, publicId, image, id, expected, Date.now(), row.policy).first();
  if (!changed) return reply(409);
  if (next !== "reviewing" && currentPolicy(env, row.policy)) await notify(env, row, next).catch(() => {});
  return reply(await available(env, id) ? 204 : 404);
}

async function published(request, env, id) {
  if (request.method !== "GET") return reply(405, null, publicHeaders);
  if (env.PUBLIC_FEED_ENABLED !== "true" || !currentPolicy(env, env.PROMOTIONS_POLICY_DATE)) {
    return reply(id ? 404 : 200, id ? null : [], publicHeaders);
  }
  const active = "restriction='none' AND state='approved' AND policy=? AND expires>? AND ? BETWEEN approved_start AND approved_end";
  if (!id) {
    const { results } = await env.DB.prepare(`SELECT public_id AS id, public_id || '.png' AS image,
      title, category, url, approved_start AS start, approved_end AS end FROM applications WHERE ${active}`)
      .bind(env.PROMOTIONS_POLICY_DATE, Date.now(), date()).all();
    const current = await env.DB.prepare(`SELECT public_id FROM applications WHERE ${active}`)
      .bind(env.PROMOTIONS_POLICY_DATE, Date.now(), date()).all();
    const visible = new Set(current.results.map(row => row.public_id));
    return reply(200, results.filter(row => visible.has(row.id)), publicHeaders);
  }
  const row = await env.DB.prepare(`SELECT publication FROM applications WHERE ${active} AND public_id=?`)
    .bind(env.PROMOTIONS_POLICY_DATE, Date.now(), date(), id).first();
  if (!row) return reply(404, null, publicHeaders);
  const current = await env.DB.prepare(`SELECT 1 FROM applications WHERE ${active} AND public_id=?`)
    .bind(env.PROMOTIONS_POLICY_DATE, Date.now(), date(), id).first();
  if (!current) return reply(404, null, publicHeaders);
  const binary = atob(row.publication);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Response(bytes, {
    headers: { ...publicHeaders, "Content-Type": "image/png" },
  });
}

export default {
  async scheduled(controller, env) {
    const now = Date.now();
    // Separate commits keep ordinary expiry independent of a broken rotation.
    const remove = env.removeExpired || ((sql, ...args) => env.DB.prepare(sql).bind(...args).run());
    await remove("DELETE FROM applications WHERE expires<=? AND restriction IN ('none','publication')", now);
    await remove(`DELETE FROM applications WHERE expires<=? AND restriction='stopped' AND EXISTS (${readyGeneration})`, now, rotation);
    // A missing or altered trigger skips deletion. Surface that fault to Cron.
    await intakeGeneration(env);
  },

  async fetch(request, env, ctx) {
    try {
      const { pathname, search } = new URL(request.url);
      if (search) return reply(404);
      const feed = pathname.match(/^\/promotions(?:\/(p-[0-9a-f]{32})\.png)?$/);
      if (feed) return await published(request, env, feed[1]);
      if (request.headers.get("Origin") !== (env.DIRECT_ORIGIN || origin)) return new Response(null, { status: 403 });
      const route = pathname.match(/^\/admin(?:\/([a-f0-9]{64})(?:\/(image|review|approve|reject|withdraw|retry\/(received|approved|rejected|withdrawn)))?)?$/);
      if (!route && !["/applications", "/status", "/intake"].includes(pathname)) return reply(404);
      if (request.method === "OPTIONS") return reply(204);
      if (route) return await admin(request, env, route);
      if (request.method !== (pathname === "/intake" ? "GET" : "POST")) return reply(405);
      const { success } = await env.RATE_LIMITER.limit({
        key: pathname + ":" + (env.peer || request.headers.get("CF-Connecting-IP") || "unknown"),
      });
      if (!success) return reply(429);
      return pathname === "/status" ? await status(request, env) : await apply(request, env, ctx);
    } catch {
      return reply(503);
    }
  },
};
