"use strict";

const form = document.querySelector("form");
const fields = form.elements;
const section = form.querySelector("fieldset");
const result = document.getElementById("result");
const submit = form.querySelector("button");
const preview = form.querySelector(".picture img");
const error = document.getElementById("image-error");
const endpoint = "https://linkhu-promotions.nageunelab.workers.dev/applications";

function update() {
  preview.alt = fields.title.value.trim() || "선택한 배너";
  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  fields.start.min = today;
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
form.addEventListener("input", update);
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!accepting || section.hidden) return;
  update();
  if (section.disabled || !form.reportValidity()) return;
  const body = new FormData(form);
  section.disabled = true;
  submit.textContent = "보내는 중…";
  result.textContent = "";
  try {
    const response = await fetch(endpoint, {
      method: "POST", body, credentials: "omit", referrerPolicy: "no-referrer",
      redirect: "error", signal: AbortSignal.timeout(30000),
    });
    if (response.status === 429) {
      result.textContent = "신청 한도에 도달했어요. 1분 뒤 다시 시도해 주세요. 같은 이메일로는 24시간에 3건까지 신청할 수 있어요.";
    } else if (response.status === 409) {
      result.textContent = "개인정보 처리방침이 바뀌었어요. 페이지를 새로고침하고 변경된 내용을 확인한 뒤 다시 신청해 주세요.";
    } else if ([400, 413, 415].includes(response.status)) {
      result.textContent = "입력한 주소, 날짜, 이메일과 이미지 형식 및 크기를 확인해 주세요.";
    } else if (response.ok) {
      const { id } = await response.json();
      if (!/^[a-f0-9]{64}$/.test(id)) throw new Error();
      form.reset();
      preview.removeAttribute("src");
      preview.alt = "";
      document.getElementById("instructions").hidden = true;
      section.hidden = true;
      result.textContent = "신청을 접수했습니다. 접수 번호 " + id.slice(0, 12) + " (보관해 주세요). 접수 메일의 전용 링크에서 상태를 확인할 수 있어요. 메일이 늦어지면 스팸함도 확인해 주세요. 검토 결과는 이메일로 알려 드려요.";
    } else {
      throw new Error();
    }
  } catch {
    result.textContent = "접수 여부를 확인할 수 없어요. 입력 내용은 그대로 두고 잠시 후 다시 보내 주세요.";
  } finally {
    submit.textContent = "홍보 신청 보내기";
    section.disabled = section.hidden;
    result.focus();
  }
});

update();
section.disabled = false;
const policy = fields.policy?.value;
const accepting = form.dataset.open === "true" && /^\d{4}-\d{2}-\d{2}$/.test(policy)
  && Number.isFinite(Date.parse(policy)) && new Date(policy).toISOString().startsWith(policy)
  && policy <= fields.start.min && document.getElementById("cloudflare-terms")?.textContent.trim()
  && document.getElementById("resend-terms")?.textContent.trim();
if (accepting) {
  document.getElementById("agreements").hidden = false;
  document.getElementById("preparing").hidden = true;
  document.getElementById("instructions").hidden = false;
  submit.disabled = false;
  submit.textContent = "홍보 신청 보내기";
}
