import { states, get, api } from "../review.js";

const mailStates = {
  pending: "발송 대기", sending: "요청 중", accepted: "발송 요청 수락",
  unknown: "요청 결과 미확인", failed: "발송 요청 실패",
};
const date = (ms = Date.now()) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
const notice = get("notice");
const desk = get("desk");
const queue = get("rights-queue");
const rightsLogin = get("rights-login");
if (rightsLogin) rightsLogin.hidden = rightsLogin.disabled = true;
const login = get("login");
const filter = get("filter");
const original = get("original");
const approve = get("approve");
const reject = get("reject");
let session;
let entries = [];
let selected;
let busy = false;

function clearDetail() {
  selected = null;
  get("detail").hidden = true;
  for (const id of ["title", "summary", "facts", "mail", "range", "image-note"]) get(id).replaceChildren();
  original.removeAttribute("src");
  original.alt = "";
  original.hidden = true;
  approve.reset();
  for (const input of approve.querySelectorAll("input")) {
    input.removeAttribute("min");
    input.removeAttribute("max");
  }
  reject.reset();
  reject.elements.reason.setCustomValidity("");
}

function logout() {
  session = null;
  busy = false;
  entries = [];
  clearDetail();
  get("list").replaceChildren();
  queue?.replaceChildren();
  get("count").textContent = notice.textContent = "";
  filter.value = "";
  desk.hidden = get("logout").hidden = true;
  login.hidden = login.inert = false;
  login.reset();
  get("token").focus();
}

function run(work, rights = false) {
  if (busy) return;
  busy = desk.inert = login.inert = true;
  const current = session;
  notice.textContent = "처리하고 있어요.";
  // Invalidate delayed responses, including image decoding, on logout.
  const check = () => { if (current !== session) throw new Error(); };
  let retryMail = false;
  let retryAccepted = false;
  async function request(path = "", body) {
    check();
    retryMail = path.includes("/retry/");
    // Only a fresh detail response can restore retry controls.
    if (retryMail || !path) get("mail").replaceChildren();
    const response = await api("admin" + path, body, current.token);
    if (retryMail && response.status === 204) retryAccepted = true;
    const data = response.status === 204 ? null
      : path.endsWith("/image") ? await response.blob() : await response.json();
    check();
    return data;
  }
  work(request, check).then(() => {
    check();
    notice.textContent = "";
  }).catch((error) => {
    if (current !== session) return;
    if (error === 401 || desk.hidden) logout();
    const errors = {
      401: "관리자 토큰을 확인해 주세요.",
      400: "게시 기간이나 반려 사유를 확인해 주세요.",
      409: retryMail ? "재시도할 수 없어요. 화면을 새로고침한 뒤 신청을 다시 선택해 최신 발송 이력과 발송사 기록을 대조해 주세요." : "신청 상태가 바뀌었거나 재시도할 수 없어요. 목록을 새로고침해 주세요.",
      415: "게시용 이미지를 만들 수 없어요. 원본 형식과 크기를 확인해 주세요.",
      404: "신청을 찾을 수 없어요. 목록을 새로고침해 주세요.",
      502: "발송 요청 수락을 확인하지 못했어요. 신청을 다시 선택해 발송 이력과 발송사 기록을 대조해 주세요.",
    };
    if (rights) {
      notice.textContent = (error === 401 ? "다시 로그인해 주세요. " : "")
        + "처리 여부를 확인하지 못했어요. 한 탭에서 개인정보 요청을 처음부터 다시 확인해 주세요.";
    } else if (retryAccepted) {
      const next = error === 401 ? "다시 로그인한 뒤 신청을 선택해" : "신청을 다시 선택해";
      notice.textContent = `발송 요청은 수락됐지만 이력을 불러오지 못했어요. 다시 발송하지 말고 ${next} 발송 이력과 발송사 기록을 대조해 주세요.`;
    } else {
      notice.textContent = errors[error] || (retryMail
        ? "처리 결과를 확인할 수 없어요. 다시 발송하기 전에 해당 신청을 열어 발송 이력과 발송사 기록을 대조해 주세요."
        : "처리 결과를 확인할 수 없어요. 목록을 새로고침하고 신청을 다시 선택해 주세요.");
    }
    notice.focus();
  }).finally(() => {
    if (current !== session) return;
    busy = desk.inert = login.inert = false;
    if (!notice.textContent) (rights ? queue : selected ? get("title") : filter).focus();
  });
}

function showRights(after, key) {
  run(async (request, check) => {
    queue.replaceChildren();
    if (key) await request("/rights", key);
    const rows = after ? await request("/rights/next", after) : await request("/rights/0");
    check();
    login.hidden = true;
    desk.hidden = get("logout").hidden = false;
    const summary = document.createElement("p");
    summary.textContent = rows.length ? "한 탭에서만 처리하고 목록이 바뀌면 처음부터 확인하세요. 오발송은 즉시 확인하세요. 오수신자 본인 주소에 관한 요구는 최초 요구 시점부터 신고와 권리 절차를 함께 진행하세요. 재접수나 추가 동의 없이 필요한 조치를 확인하고 타인 신청에 대한 권한은 따로 확인하세요. 구판 철회는 범위를 확인하고 남은 동의로 처리를 재개하지 마세요. 통상 10일 내 안내하며 정지·철회 불가 사유는 지체 없이 알리세요."
      : after ? "다음 요청이 없어요. 처음부터 다시 확인해 주세요." : "남은 요청이 없어요.";
    queue.append(summary);
    for (const [index, row] of rows.entries()) {
      const item = document.createElement("p");
      const time = new Date(row.received + 9 * 3600000).toISOString().slice(0, 23).replace("T", " ");
      const label = time + " (한국 시각) · 이 목록 " + (index + 1) + "번 · " + row.record_key.slice(0, 8);
      item.textContent = label + " 접수 · " + date(row.received + 9 * 86400000) + "까지 안내 점검 · " + row.kind + " · " + row.scope
        + (row.sections ? " · " + row.sections : "") + " · " + row.email
        + (row.version ? " · 판본 " + row.version + " · 수집·이용 동의 " + (row.consent ? "있음" : "없음")
          + " · 이번 일본 이전 동의 " + (row.transfer ? "있음" : "없음") : " · 판본과 동의 기록 별도 확인");
      const button = document.createElement("button");
      button.textContent = "처리 완료 후 파기";
      button.setAttribute("aria-label", label + " 처리 완료 후 파기");
      button.onclick = () => {
        if (confirm(label + "\n본인·대리권과 회신 경로를 확인하고 필요한 조치와 안내를 마쳤나요? 이 요청과 회신 주소를 파기합니다.")) {
          showRights(null, row.record_key);
        }
      };
      item.append(button);
      queue.append(item);
    }
    if (rows.length === 20) {
      const next = document.createElement("button");
      next.textContent = "다음 요청 보기";
      next.onclick = () => showRights(rows.at(-1).record_key);
      queue.append(next);
    }
  }, true);
}

function renderList() {
  const items = entries.filter((entry) => !filter.value || entry.state === filter.value);
  get("count").textContent = items.length ? `신청 ${items.length}건, 최근 접수순` : "해당하는 신청이 없어요.";
  get("list").replaceChildren(...items.map((entry) => {
    const button = document.createElement("button");
    const info = document.createElement("small");
    info.textContent = `${states[entry.state]} / ${date(entry.received)} / ${entry.id.slice(0, 12)}`;
    button.append(entry.title, info);
    button.setAttribute("aria-pressed", String(entry.id === selected?.id));
    button.onclick = () => run((request, check) => openEntry(entry.id, request, check));
    return button;
  }));
}

function display(entry) {
  selected = entry;
  renderList();
  get("detail").hidden = false;
  get("title").textContent = entry.title;
  get("summary").textContent = `${states[entry.state]} / ${entry.category} / 접수 번호 ${entry.id.slice(0, 12)}`;
  const facts = {
    "연결 주소": entry.url, "신청 내용": entry.description, "이메일": entry.email,
    "희망 기간": `${entry.start} ~ ${entry.end}`,
  };
  if (entry.approved_start) facts["확정 기간"] = `${entry.approved_start} ~ ${entry.approved_end}`;
  if (entry.reason) facts["반려 사유"] = entry.reason;
  for (const [key, value] of Object.entries(facts)) {
    const term = document.createElement("dt");
    const definition = document.createElement("dd");
    term.textContent = key;
    definition.textContent = value;
    get("facts").append(term, definition);
  }
  const hold = entry.policyCurrent === false;
  if (hold) get("summary").append(" / 동의한 방침을 확인해야 합니다. 검토, 공개와 발송을 보류합니다.");
  get("review").hidden = hold || entry.state !== "received";
  get("withdraw").hidden = !["approved", "live"].includes(entry.state);
  const today = date();
  const last = date(entry.expires - 86400000);
  reject.hidden = hold || entry.state !== "reviewing";
  approve.hidden = reject.hidden || today > last;
  get("expired").hidden = reject.hidden || today <= last;
  approve.querySelector("button").disabled = true;
  if (!approve.hidden) {
    const { start, end } = approve.elements;
    start.min = today;
    start.max = end.max = last;
    start.value = entry.start >= today ? entry.start : today;
    end.min = start.value;
    end.value = entry.end >= start.value ? entry.end : start.value;
    get("range").textContent = `오늘부터 ${last}까지 승인할 수 있어요(한국 시간).`;
  }
  for (const item of entry.mail) {
    const line = document.createElement("p");
    const result = item.state === "failed" && item.attempts === 0 ? "미발송, 발송 설정을 확인해 주세요" : mailStates[item.state];
    line.textContent = `${states[item.event]} 안내 / ${result} / ${item.attempts}회`;
    if (item.retry && ["failed", "unknown"].includes(item.state) && Number.isSafeInteger(item.attempts) && item.attempts >= 0) {
      const button = document.createElement("button");
      button.className = "secondary";
      button.textContent = states[item.event] + " 안내 재시도";
      button.onclick = () => {
        if (busy || selected !== entry || !get("mail").contains(button)) return;
        if (item.attempts === 0 || confirm("발송사 기록과 최초 요청을 대조했나요? 미수락 건만 같은 내용으로 다시 요청해 주세요.")) {
          change("retry/" + item.event, String(item.attempts));
        }
      };
      line.append(button);
    }
    if (!item.retry && ["failed", "unknown"].includes(item.state)) line.append(" / 재시도 종료");
    get("mail").append(line);
  }
}

async function openEntry(id, request, check) {
  clearDetail();
  const entry = await request("/" + id);
  check();
  if (entry.id !== id) throw new Error();
  display(entry);
  try {
    const blob = await request("/" + id + "/image");
    check();
    if (!["image/png", "image/jpeg"].includes(blob.type)) throw new Error();
    const url = URL.createObjectURL(blob);
    original.src = url;
    try {
      await original.decode();
    } finally {
      URL.revokeObjectURL(url);
    }
    check();
    if (original.naturalWidth !== original.naturalHeight * 4 || original.naturalWidth > 4096) throw new Error();
    original.alt = entry.title;
    original.hidden = false;
    approve.querySelector("button").disabled = approve.hidden;
  } catch (error) {
    check();
    if (error === 401) throw error;
    get("image-note").textContent = "원본을 열 수 없어 승인할 수 없어요. 잠시 뒤 신청을 다시 선택해 주세요.";
  }
}

async function refresh(request, check) {
  const rows = await request();
  check();
  entries = rows;
  clearDetail();
  renderList();
  login.hidden = true;
  desk.hidden = get("logout").hidden = false;
}

function change(action, body = "") {
  const id = selected.id;
  run(async (request, check) => {
    if (action === "approve") {
      const canvas = document.createElement("canvas");
      // Never reuse the uploaded byte stream, even for a canvas-generated original.
      canvas.width = original.naturalWidth === 1088 ? 1092 : 1088;
      canvas.height = canvas.width / 4;
      canvas.getContext("2d").drawImage(original, 0, 0, canvas.width, canvas.height);
      const file = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!file) throw 415;
      body.set("image", file);
    }
    await request("/" + id + "/" + action, body);
    await refresh(request, check);
    await openEntry(id, request, check);
  });
}

for (const [value, label] of Object.entries(states)) filter.add(new Option(label, value));
filter.onchange = () => { clearDetail(); renderList(); };
get("refresh").onclick = () => run(refresh);
get("logout").onclick = logout;
window.addEventListener("pagehide", logout);
login.onsubmit = (event) => {
  event.preventDefault();
  if (busy) return;
  const rights = event.submitter?.id === "rights-login";
  if (rights && (!queue || !rightsLogin || rightsLogin.hidden || rightsLogin.disabled)) return;
  session = { token: get("token").value };
  login.reset();
  if (get("rights-desk") && get("applications")) {
    get("rights-desk").hidden = !rights;
    get("applications").hidden = !!rights;
  }
  if (rights) showRights();
  else run(refresh);
};
get("review").onclick = () => change("review");
get("withdraw").onclick = () => {
  if (confirm("홍보 신청 승인을 철회할까요?")) change("withdraw");
};
approve.elements.start.oninput = () => { approve.elements.end.min = approve.elements.start.value || date(); };
approve.onsubmit = (event) => {
  event.preventDefault();
  if (approve.hidden || approve.querySelector("button").disabled) return;
  if (date() > approve.elements.end.max) {
    approve.hidden = true;
    approve.querySelector("button").disabled = true;
    get("expired").hidden = false;
    return;
  }
  if (confirm("표시된 기간으로 승인하고 검토 결과가 준비됐다고 알릴까요?")) change("approve", new FormData(approve));
};
reject.elements.reason.oninput = () => reject.elements.reason.setCustomValidity("");
reject.onsubmit = (event) => {
  event.preventDefault();
  const reason = reject.elements.reason;
  if (!reason.value.trim()) {
    reason.setCustomValidity("반려 사유를 입력해 주세요.");
    reason.reportValidity();
  } else if (confirm("사유를 내부에 기록하고 반려할까요? 메일에는 검토 결과가 준비됐다고만 알려요.")) {
    change("reject", reason.value.trim());
  }
};

// Reveal the alternate submitter only after the matching desk and handlers are ready.
if (rightsLogin && queue && document.documentElement.hasAttribute("data-direct")
  && get("rights-desk") && get("applications") && get("rights-list")) {
  get("rights-list").onclick = () => showRights();
  rightsLogin.type = "submit";
  rightsLogin.disabled = rightsLogin.hidden = false;
}
