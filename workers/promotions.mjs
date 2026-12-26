// GitHub Pages 및 확장 배포물과 분리된 비공개 신청 접수 전용 Worker.
const origin = "https://linkhu.nageunelab.com";
const maxFile = 2 * 1024 * 1024;
const maxBody = maxFile + 32 * 1024;
const fields = ["title", "category", "url", "description", "start", "end", "email",
  "image", "consent", "transfer"];

const headers = {
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Methods": "POST",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store",
  "Vary": "Origin",
};

function reply(status, id) {
  return new Response(id ? JSON.stringify({ id }) : null, {
    status, headers: { ...headers, "Content-Type": "application/json" },
  });
}

function validDate(text) {
  const time = Date.parse(text);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && Number.isFinite(time)
    && new Date(time).toISOString().startsWith(text);
}

function readFields(data) {
  if ([...data.keys()].length !== fields.length || !fields.every((key) => data.has(key))) return;
  const { image, ...entry } = Object.fromEntries(data);
  if (!(image instanceof File) || !image.size || image.size > maxFile) return;
  for (const [key, value] of Object.entries(entry)) {
    if (typeof value !== "string" || !value.trim()) return;
    entry[key] = value.trim();
  }
  const { title, category, url, description, start, end, email, consent, transfer } = entry;
  if (consent !== "yes" || transfer !== "yes" || title.length > 16 || /[\r\n]/.test(title)
    || !["동아리", "행사", "학생 제작 서비스", "제휴", "기타"].includes(category)
    || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    || description.length > 1000 || url.length > 1024 || !/^https:\/\//i.test(url)
    || !validDate(start) || !validDate(end) || end < start
    || start < new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10)) return;
  const link = new URL(url);
  if (link.username || link.password) return;
  return { title, category, url, description, start, end, email, consent, transfer, image };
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

async function parse(request) {
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBody) {
      reader.releaseLock();
      return reply(413);
    }
    chunks.push(value);
  }
  const body = new Response(new Blob(chunks), {
    headers: { "Content-Type": request.headers.get("Content-Type") },
  });
  const data = readFields(await body.formData());
  if (!data) return reply(400);
  const bytes = new Uint8Array(await data.image.arrayBuffer());
  if (!validImage(bytes, data.image.type)) return reply(415);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  data.image = { type: data.image.type, base64: btoa(binary) };
  return data;
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== "/applications") return new Response(null, { status: 404 });
    if (request.headers.get("Origin") !== origin) return new Response(null, { status: 403 });
    if (request.method === "OPTIONS") return reply(204);
    if (request.method !== "POST") return reply(405);
    if (!/^multipart\/form-data;/i.test(request.headers.get("Content-Type"))) return reply(415);
    if (Number(request.headers.get("Content-Length")) > maxBody) return reply(413);
    try {
      const { success } = await env.RATE_LIMITER.limit({
        key: request.headers.get("CF-Connecting-IP") || "unknown",
      });
      if (!success) return reply(429);
      const data = await parse(request).catch(() => reply(400));
      if (data instanceof Response) return data;

      // 정규화한 내용과 파일이 같으면 재시도에도 같은 키를 쓴다.
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(data)));
      const id = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
      if (await env.APPLICATIONS.get(id, "stream")) return reply(200, id);
      const record = { ...data, receivedAt: new Date().toISOString() };
      await env.APPLICATIONS.put(id, JSON.stringify(record), { expirationTtl: 30 * 86400 });
      return reply(201, id);
    } catch {
      return reply(503);
    }
  },
};
