import { states, get, api } from "../review.js";

const direct = document.documentElement.hasAttribute("data-direct");
let token = direct ? location.hash.slice(1) : "";
history.replaceState(null, "", location.pathname);
const lookup = get("lookup");
get("duration").hidden = !direct;
let active = true;
window.addEventListener("pagehide", () => {
  active = false;
  token = "";
  lookup.hidden = true;
  get("detail").hidden = true;
  get("detail").replaceChildren();
  if (direct) get("notice").textContent = "신청 상태를 보려면 안내 메일의 링크를 다시 열어 주세요.";
});

async function show(token) {
  get("notice").textContent = "신청 상태를 불러오고 있어요.";
  const entry = await (await api("status", token)).json();
  if (!active) return;
  const descriptions = {
    received: "운영자가 검토한 뒤 결과를 이메일로 안내해요.",
    approved: `승인 기간 ${entry.start} ~ ${entry.end} (한국 시간). 승인이 팝업 노출을 보장하지는 않아요.`,
    reviewing: "운영자가 신청 내용을 검토하고 있어요.",
    rejected: "반려 사유\n" + entry.reason,
    ended: `승인 기간 ${entry.start} ~ ${entry.end} (한국 시간)이 끝났어요. 실제 노출 여부는 이 화면에서 알 수 없어요.`,
    withdrawn: "홍보 신청 승인이 철회됐어요.",
  };
  get("state").textContent = states[entry.state];
  get("receipt").textContent = "접수 번호 " + entry.receipt;
  get("description").textContent = descriptions[entry.state] || `게시 기간 ${entry.start} ~ ${entry.end} (한국 시간)`;
  get("detail").hidden = false;
  get("notice").textContent = "";
}

function failed(error) {
  if (!active) return;
  get("notice").textContent = error === 404
    ? "링크가 만료되었거나 올바르지 않아요. 안내 메일의 링크를 다시 열어 주세요."
    : "상태를 불러오지 못했어요. 잠시 뒤 안내 메일의 링크를 다시 열어 주세요.";
}
if (/^[a-f0-9]{64}$/.test(token)) {
  get("notice").textContent = "본인이 신청한 메일의 링크인지 확인해 주세요. 버튼을 누르면 일본 서버에 전용 조회값을 보내 신청 결과를 확인합니다.";
  lookup.hidden = false;
  lookup.onclick = event => {
    if (!event.isTrusted || !active || !token) return;
    lookup.hidden = true;
    const value = token;
    token = "";
    show(value).catch(failed);
  };
} else if (direct) {
  token = "";
  failed(404);
}
