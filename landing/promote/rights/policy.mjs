// A reviewed release must supply the same text and version to the form and API.
export const approvedRights = null;

export const kinds = ["열람", "정정", "삭제", "처리 정지", "동의 철회", "이의 제기", "오발송 신고", "번호 분실", "일반 문의"];
export const scopes = ["홍보 신청", "상태 조회", "안내 메일", "일본 이전", "미국 이전", "전체"];
export const sections = ["항목과 내용", "수집 및 이용 목적", "보유 및 이용 기간", "제3자 제공 현황", "동의 사실과 내용"];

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
    && ["rights", "misdelivery", "inquiry", "connection"].every(key =>
      text(policy[key]?.basis) && typeof policy[key].consent === "boolean");
}
