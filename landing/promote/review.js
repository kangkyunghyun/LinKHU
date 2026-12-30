export const states = {
  received: "접수", reviewing: "검토 중", approved: "승인", live: "게시 중", ended: "승인 기간 종료",
  rejected: "반려", withdrawn: "승인 철회",
};

export const get = (id) => document.getElementById(id);

export async function api(path, body, token) {
  if (!document.documentElement.hasAttribute("data-direct")) throw 503;
  const response = await fetch("/" + path, {
    mode: "same-origin",
    method: body === undefined ? "GET" : "POST", body,
    headers: { "X-LinKHU": "1", ...(token ? { Authorization: "Bearer " + token } : {}) },
    credentials: "omit", referrerPolicy: "no-referrer", redirect: "error",
    cache: "no-store", signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw response.status;
  return response;
}
