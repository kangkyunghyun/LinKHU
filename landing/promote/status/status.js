import { states, get } from "../review.js";

// Pin the reviewed origin and connect-src together only when lookup is authorized.
const statusOrigin = "";
const lookup = get("lookup");
const code = get("code");
const notice = get("notice");
const enabled = code && statusOrigin.startsWith("https://") && new URL(statusOrigin).origin === statusOrigin;
let token;
let pending;

function clearProof() {
  token = "";
  if (!code) return;
  code.value = "";
  get("verification").hidden = lookup.hidden = true;
}

function reset() {
  pending?.abort();
  pending = undefined;
  clearProof();
  get("duration").hidden = get("detail").hidden = true;
  get("state").textContent = get("description").textContent = "";
  if (enabled) notice.textContent = "신청 상태를 보려면 안내 메일의 링크를 다시 열어 주세요.";
}

function openLink() {
  reset();
  const hash = location.hash;
  history.replaceState(null, "", location.pathname);
  if (!enabled) return;
  token = /^#v2\.([a-f0-9]{64})$/.exec(hash)?.[1];
  if (!token) return;
  notice.textContent = "본인이 신청한 경우에만 확인해 주세요. 내 신청 상태 확인을 누르면 일본 서버로 IP 주소와 요청 경로, 메일 링크의 조회값과 비공개 확인번호를 보냅니다.";
  get("duration").hidden = get("verification").hidden = lookup.hidden = false;
}

async function show(body, signal) {
  notice.textContent = "신청 상태를 불러오고 있어요.";
  const response = await fetch(new URL("/status", statusOrigin), {
    method: "POST", body, mode: "cors", credentials: "omit", referrerPolicy: "no-referrer",
    redirect: "error", cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
  });
  if (!response.ok) throw response.status;
  const entry = await response.json();
  if (signal.aborted || location.hash) return;
  const descriptions = {
    received: "검토 결과가 준비되면 이메일로 알려 드려요.",
    approved: `승인 기간 ${entry.start} ~ ${entry.end} (한국 시간). 승인이 팝업 노출을 보장하지는 않아요.`,
    reviewing: "운영자가 신청 내용을 검토하고 있어요.",
    rejected: "반려 사유\n" + entry.reason,
    ended: `승인 기간 ${entry.start} ~ ${entry.end} (한국 시간)이 끝났어요. 실제 노출 여부는 이 화면에서 알 수 없어요.`,
    withdrawn: "홍보 신청 승인이 철회됐어요.",
  };
  get("state").textContent = states[entry.state];
  get("description").textContent = descriptions[entry.state] || `게시 기간 ${entry.start} ~ ${entry.end} (한국 시간)`;
  get("detail").hidden = false;
  notice.textContent = "";
  get("state").focus();
}

lookup.onclick = async event => {
  if (!event.isTrusted || !token || location.hash || !code.reportValidity()) return;
  const body = token + "." + code.value;
  clearProof();
  const request = new AbortController();
  pending = request;
  try {
    await show(body, request.signal);
  } catch (error) {
    if (request.signal.aborted || location.hash) return;
    notice.textContent = error === 429
      ? "조회 한도에 도달했어요. 1분 뒤 메일의 링크를 다시 열어 주세요."
      : error === 404
        ? "신청 상태를 확인할 수 없어요. 메일의 링크를 다시 열어 확인번호를 확인해 주세요."
        : "조회에 실패했어요. 잠시 후 메일의 링크를 다시 열어 주세요.";
    notice.focus();
  } finally {
    if (pending === request) pending = undefined;
  }
};

window.addEventListener("pagehide", reset);
window.addEventListener("pageshow", event => {
  if (event.persisted) openLink();
});
window.addEventListener("popstate", openLink);
window.onhashchange = () => {
  // A preceding popstate may already have consumed this fragment.
  if (location.hash || location.href.endsWith("#")) openLink();
};
openLink();
