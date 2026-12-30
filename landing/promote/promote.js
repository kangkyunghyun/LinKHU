"use strict";

const form = document.querySelector("form");
const fields = form.elements;
const section = form.querySelector("fieldset");
const result = document.getElementById("result");
const submit = form.querySelector("button");
const preview = form.querySelector(".picture img");
const error = document.getElementById("image-error");
const intakeOrigin = "";
const endpoint = intakeOrigin && new URL("/applications", intakeOrigin);

let retryStart;
let privateCode;
let unconfirmed = false;
let editedAfterSend = false;

function showResult(message, prior = unconfirmed) {
  const warning = prior || editedAfterSend ? "이전 신청의 접수 여부는 아직 확인되지 않았어요. " : "";
  const edit = editedAfterSend && !section.hidden ? "수정한 내용은 별도 신청으로 접수될 수 있어요. " : "";
  result.textContent = warning + edit + message;
}

function update() {
  preview.alt = fields.title.value.trim() || "선택한 배너";
  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  fields.start.min = retryStart || today;
  fields.start.max = fields.end.max = new Date(Date.now() + 29 * 86400000 + 9 * 3600000).toISOString().slice(0, 10);
  fields.end.min = fields.start.value || today;
  const url = URL.canParse(fields.url.value) ? new URL(fields.url.value) : null;
  fields.url.setCustomValidity(url?.protocol === "https:" && !url.username && !url.password
    && !/[\s\\]/.test(fields.url.value) && /^https:\/\/[^/]/i.test(fields.url.value) ? "" : "로그인 정보가 없는 https:// 주소를 입력해 주세요.");
  for (const field of [fields.title, fields.description]) {
    field.setCustomValidity(field.value.trim() ? "" : "내용을 입력해 주세요.");
  }
}

async function checkImage() {
  const file = fields.image.files[0];
  preview.hidden = true;
  preview.previousElementSibling.hidden = false;
  preview.removeAttribute("src");
  error.textContent = "";
  fields.image.setCustomValidity("");
  if (!file) return;
  fields.image.setCustomValidity("이미지를 확인하고 있어요.");
  let message = "2MB 이하의 PNG 또는 JPEG 이미지를 선택해 주세요.";
  if (["image/png", "image/jpeg"].includes(file.type) && file.size <= 2 * 1024 * 1024) {
    const url = URL.createObjectURL(file);
    try {
      preview.src = url;
      await preview.decode();
      if (preview.naturalWidth !== 4 * preview.naturalHeight || preview.naturalWidth > 4096) {
        message = "가로가 세로의 4배이고 가로 4096px 이하인 이미지를 선택해 주세요.";
      } else {
        message = "";
        preview.hidden = false;
        preview.previousElementSibling.hidden = true;
      }
    } catch {
      message = "이미지를 읽을 수 없어요. 파일을 다시 선택해 주세요.";
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  if (fields.image.files[0] !== file) return;
  error.textContent = message;
  fields.image.setCustomValidity(message);
}

fields.image.addEventListener("change", checkImage);
let generation;
let pending;

function reconfirm(message = "이번에는 신청서를 보내지 않았어요. 접수 조건을 확인해 주세요.", prior = unconfirmed) {
  fields.consent.checked = fields.transfer.checked = false;
  generation = undefined;
  showResult(message + " 안내가 바뀌었다면 새로고침한 뒤 내용을 읽고 두 항목에 다시 동의해 주세요.", prior);
}

function cancelSubmission() {
  if (!pending) return;
  const { controller, stage, prior } = pending;
  pending = undefined;
  controller.abort();
  section.disabled = false;
  submit.textContent = "홍보 신청 보내기";
  if (stage === "checking") showResult("이번에는 신청서를 보내지 않았어요.");
  if (stage === "sending") showResult("이번 신청의 접수 여부를 확인하지 못했어요. 입력 내용과 파일을 그대로 두고 접수 메일을 확인해 주세요.", prior);
}

window.addEventListener("pagehide", () => {
  cancelSubmission();
  if (section.hidden) showResult("접수 화면을 닫아 확인번호를 지웠어요. 분실했다면 privacy@nageunelab.com으로 문의해 주세요.");
  fields.consent.checked = fields.transfer.checked = false;
});
window.addEventListener("pageshow", update);
form.addEventListener("input", (event) => {
  cancelSubmission();
  const edited = event?.target !== fields.consent && event?.target !== fields.transfer;
  if (edited) privateCode = undefined;
  if (unconfirmed && edited) {
    editedAfterSend = true;
    unconfirmed = false;
    retryStart = undefined;
    showResult("");
  }
  update();
});

function sameNotice() {
  return form.dataset.open === "true" && fields.policy.value === policy
    && document.getElementById("application-notice")?.innerHTML.trim() === approvedNotice;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!accepting || section.hidden || pending) return;
  update();
  if (section.disabled || !fields.consent.checked || !fields.transfer.checked || !form.reportValidity()) return;
  if (!sameNotice()) return reconfirm();
  const controller = new AbortController();
  const prior = unconfirmed;
  const request = { controller, stage: "checking", prior };
  pending = request;
  const options = {
    mode: "cors",
    cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", redirect: "error",
    signal: controller.signal,
  };
  const timer = setTimeout(() => controller.abort(), 30000);
  const start = fields.start.value;
  const previousStart = retryStart;
  const unchanged = Array.from(fields).filter(field => field.name).map(field => {
    const value = field.value;
    const file = field.files?.[0];
    return () => field.value === value && field.files?.[0] === file;
  });
  section.disabled = true;
  submit.textContent = "접수 확인 중…";
  showResult("");
  try {
    const check = await fetch(new URL("/intake", endpoint), options);
    if (request !== pending) return;
    if (check.status === 429) return showResult("접수 확인 요청 한도에 도달해 이번에는 신청서를 보내지 않았어요. 1분 뒤 다시 확인해 주세요.");
    if (check.status !== 200 || check.redirected || check.headers.get("Cache-Control") !== "no-store"
      || !/^application\/json(?:;|$)/i.test(check.headers.get("Content-Type"))) throw new Error();
    const info = await check.json();
    if (request !== pending) return;
    controller.signal.throwIfAborted();
    if (Object.keys(info).length !== 2 || typeof info.generation !== "string"
      || !/^[a-f0-9]{32}$/.test(info.generation)) throw new Error();
    if (info.policy !== policy || (generation && generation !== info.generation)) return reconfirm();
    // Disabled controls are excluded from FormData. Recheck before reading the file.
    section.disabled = false;
    if (section.hidden || !sameNotice() || !unchanged.every(matches => matches())) return reconfirm();
    if (!form.reportValidity()) return;
    generation = info.generation;
    const body = new FormData(form);
    if (request !== pending) return;
    body.set("image", body.get("image"), "banner");
    body.set("generation", generation);
    // An unchanged retry must prove it came from this submission, even after a lost response.
    privateCode ??= crypto.randomUUID().replaceAll("-", "");
    body.set("confirmation", privateCode);
    section.disabled = true;
    submit.textContent = "보내는 중…";
    request.stage = "sending";
    // The page can be hidden after storage but before the receipt arrives.
    unconfirmed = true;
    retryStart = start;
    const response = await fetch(endpoint, { ...options, method: "POST", body });
    if (request !== pending) return;
    // A conflict may follow storage, but does not grant a new date exception.
    if ([400, 413, 415, 429].includes(response.status)) {
      unconfirmed = prior;
      retryStart = previousStart;
    }
    if (response.status === 429) {
      // The status already confirms the limit even if reading the details is interrupted.
      request.stage = "limited";
      const message = "한도 초과로 이번 신청은 접수되지 않았어요.";
      showResult(message);
      const detail = await response.text();
      if (request !== pending) return;
      if (!detail) showResult(message + " 1분 뒤 다시 시도해 주세요.");
      else if (JSON.parse(detail)?.limit === "email") {
        showResult(message + " 같은 이메일의 한도에 포함된 3건 중 첫 접수에서 24시간이 지난 뒤 다시 시도해 주세요.");
      }
    } else if (response.status === 409) {
      retryStart = previousStart;
      reconfirm("이번 신청의 접수 여부를 확인할 수 없어요. 접수 메일과 접수 조건을 먼저 확인해 주세요.", prior);
    } else if (response.status === 503) {
      const failure = await response.json().catch(() => null);
      if (request !== pending) return;
      if (failure?.reconfirm === true) return reconfirm("이번 신청의 접수 여부를 확인하지 못했어요. 입력 내용과 파일은 그대로 두고 접수 조건을 확인해 주세요.", prior);
      throw new Error();
    } else if ([400, 413, 415].includes(response.status)) {
      showResult("입력한 주소, 날짜, 이메일과 이미지 형식 및 크기를 확인해 주세요.");
    } else if (response.status === 200 || response.status === 201) {
      const { id } = await response.json();
      if (request !== pending) return;
      if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) throw new Error();
      unconfirmed = false;
      retryStart = undefined;
      form.reset();
      preview.removeAttribute("src");
      preview.alt = "";
      document.getElementById("instructions").hidden = true;
      section.hidden = true;
      const message = response.status === 200 ? "이번에 보낸 내용은 이미 접수됐습니다." : "이번 신청을 접수했습니다.";
      showResult(message + " 접수 번호 " + id.slice(0, 12) + " · 비공개 확인번호 " + privateCode
        + " (이 화면에서만 보여요. 안전하게 보관해 주세요). 검토 결과가 준비되면 이메일로 알려 드려요. 메일의 링크와 확인번호가 모두 있어야 조회할 수 있어요. 메일을 받지 못하거나 번호를 잃어버렸다면 다시 신청하지 말고 privacy@nageunelab.com으로 문의해 주세요. 링크와 확인번호는 문의 메일로 보내거나 공개 이슈에 올리지 마세요.");
      privateCode = undefined;
    } else {
      throw new Error();
    }
  } catch {
    if (request !== pending) return;
    if (request.stage === "limited") return;
    if (request.stage === "checking") {
      showResult("이번에는 접수 가능 여부를 확인할 수 없어 신청서를 보내지 않았어요. 잠시 후 다시 시도해 주세요.");
      return;
    }
    showResult("이번 신청의 접수 여부를 확인하지 못했어요. 입력 내용과 파일을 그대로 두고 잠시 후 다시 보내 주세요.", prior);
  } finally {
    clearTimeout(timer);
    if (request === pending) {
      pending = undefined;
      submit.textContent = "홍보 신청 보내기";
      section.disabled = section.hidden;
      result.focus();
    }
  }
});

// Pin the entire reviewed block, including the visible date and transfer table.
const approvedNotice = "";
function termsMatch(provider) {
  const text = document.getElementById(provider + "-terms")?.textContent.trim();
  if (provider === "oracle" && !/^이전 국가 일본(?:,|\.)/.test(text)) return false;
  const basis = provider === "oracle" ? "접수일" : "발송일";
  return /^이전 국가 [가-힣]{2,}(?:, [가-힣]{2,})*\. 보유 기간 (접수일|발송일)부터 30일\.$/.exec(text)?.[1] === basis;
}

update();
section.disabled = false;
const policy = fields.policy?.value;
const consents = form.querySelector("#application-notice:not([hidden]) + #consents");
const noticeReady = /^\d{4}-\d{2}-\d{2}$/.test(policy)
  && Number.isFinite(Date.parse(policy)) && new Date(policy).toISOString().startsWith(policy)
  && approvedNotice.includes('<time datetime="' + policy + '">' + policy + '</time>')
  && approvedNotice.includes("<table") && approvedNotice.includes("<tbody>") && approvedNotice.includes("<td>")
  && !/미정|미확정|확인 중|TBD|TODO|추후|⟦|⟧|<td>(?:\s|&nbsp;)*<\/td>/i.test(approvedNotice)
  && consents !== null
  && document.getElementById("application-notice")?.innerHTML.trim() === approvedNotice
  && ["IP", "경로"].every(term => approvedNotice.includes(term))
  && termsMatch("oracle")
  && termsMatch("resend");
const accepting = noticeReady && form.dataset.open === "true" && policy <= fields.start.min
  && endpoint.protocol === "https:" && endpoint.origin === intakeOrigin;
document.getElementById("agreements").hidden = !noticeReady;
if (accepting) {
  consents.hidden = false;
  document.getElementById("preparing").hidden = true;
  document.getElementById("instructions").hidden = false;
  submit.disabled = false;
  submit.textContent = "홍보 신청 보내기";
}
