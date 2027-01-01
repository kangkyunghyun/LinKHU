// A reviewed release must supply the same text and version to the form and API.
export const approvedRights = null;

export const kinds = ["열람", "정정", "삭제", "처리 정지", "동의 철회", "이의 제기", "오발송 신고", "번호 분실", "일반 문의"];
const common = ["홍보 신청", "상태 조회", "안내 메일", "일본 이전", "미국 이전", "전체"];
export const sections = ["항목과 내용", "수집 및 이용 목적", "보유 및 이용 기간", "제3자 제공 현황", "동의 사실과 내용"];

const withdrawals = ["홍보 수집·이용만", "홍보 국외 이전만(일본·미국)", "홍보 두 동의 모두",
  "이전 문의·신고 수집·이용", "이전 권리 요청의 일본 이전"];
const records = "본인 처리 기록과 대조값";
const ownAddress = "잘못 받은 안내 메일의 내 주소";

export function scopesFor(kind) {
  if (!kinds.includes(kind)) return [];
  if (kind === "동의 철회") return withdrawals;
  if (kind === "오발송 신고") return ["안내 메일"];
  if (kind === "번호 분실") return ["홍보 신청", "상태 조회", "안내 메일"];
  if (kind === "일반 문의") return common;
  return ["열람", "삭제", "처리 정지"].includes(kind)
    ? [...common, records, ownAddress] : [...common, records];
}

// Bind the release label to the approved wording and the available choices.
export async function releaseVersion(policy) {
  const content = JSON.stringify([policy, kinds.map(kind => [kind, scopesFor(kind)]), sections]);
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  return policy.version + "." + Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, "0")).join("");
}

export function purpose(kind) {
  if (kind === "오발송 신고") return "misdelivery";
  if (kind === "일반 문의" || kind === "번호 분실") return "inquiry";
  return "rights";
}

export function effective(policy) {
  const text = value => typeof value === "string" && value.trim().length > 0;
  return !!policy && policy.approved === true && typeof policy.origin === "string"
    && URL.canParse(policy.origin) && policy.origin.startsWith("https://") && new URL(policy.origin).origin === policy.origin
    && typeof policy.version === "string" && /^[a-zA-Z0-9.-]{1,40}$/.test(policy.version)
    && typeof policy.since === "string" && Date.parse(policy.since) <= Date.now()
    && new Date(policy.since).toISOString() === policy.since
    && ["recipient", "contact", "retention", "copies", "reply"].every(field => text(policy[field]))
    && policy.rights?.consent === false && policy.connection?.consent === false
    && ["rights", "misdelivery", "inquiry", "connection"].every(key =>
      text(policy[key]?.basis) && typeof policy[key].consent === "boolean");
}
