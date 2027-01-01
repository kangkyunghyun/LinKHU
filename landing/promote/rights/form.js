import { approvedRights, effective, kinds, purpose, releaseVersion, scopesFor, sections } from "./policy.mjs";

const get = id => document.getElementById(id);
const policy = approvedRights;
if (effective(policy)) {
  if (get("rights-link")) get("rights-link").hidden = false;
  else if (get("rights")) setup(get("rights"));
}

function setup(form) {
  const { kind, scope, email, use, japan } = form.elements;
  const fields = form.querySelector("fieldset");
  const result = get("result");
  const group = get("sections");
  for (const value of kinds) kind.add(new Option(value, value));
  function chooseKind() {
    scope.length = 1;
    for (const value of scopesFor(kind.value)) scope.add(new Option(value, value));
    scope.disabled = !kind.value;
    update();
  }
  const checks = sections.map(value => {
    const label = document.createElement("label");
    label.className = "check";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.value = value;
    label.append(box, value);
    group.append(label);
    return box;
  });
  get("reply").textContent = `안내 판본 ${policy.version} · ${policy.reply}`;
  get("terms").textContent = `보내기를 누르면 일본의 ${policy.recipient}(${policy.contact})에 HTTPS로 전송합니다. 먼저 IP 주소, 요청 경로, 출처와 브라우저 연결 정보가 전달되고 안내 판본과 접수 기준값을 확인합니다. 일치하면 종류, 대상, 열람 선택, 회신 주소, 판본, 기준값, 중복 방지값과 동의 여부를 보냅니다. 요청을 처리하기 위해 최초 접수 시각과 대조값도 기록합니다. ${policy.retention} ${policy.copies}`;
  let current;
  let pending;
  const retry = "접수 여부를 확인하지 못했어요. 이 화면에서 처음 보낸 내용 그대로만 다시 보낼 수 있어요. 새 탭이나 새로고침 뒤에는 중복될 수 있으니 위 이메일로 문의해 주세요.";
  const changed = "이전 요청의 접수 여부를 확인하지 못했어요. 바꾼 내용은 보내지 않았어요. 처음 보낸 내용으로 되돌리거나 위 이메일로 문의해 주세요.";
  function matches(data) {
    return kind.value === data.kind && scope.value === data.scope && email.value === data.email
      && checks.every(box => !!box.checked === data.sections.includes(box.value))
      && use.checked === data.consent && japan.checked === data.transfer;
  }
  function update() {
    group.hidden = kind.value !== "열람";
    if (group.hidden) for (const box of checks) box.checked = false;
    const selected = kind.value && policy[purpose(kind.value)];
    get("basis").textContent = [selected?.basis, policy.connection.basis].filter(Boolean).join(" ");
    use.required = !!selected?.consent;
    get("use-label").hidden = !use.required;
    use.checked = japan.checked = false;
  }
  kind.onchange = chooseKind;
  scope.onchange = update;
  email.oninput = group.onchange = update;
  chooseKind();
  fields.disabled = form.hidden = false;
  get("closed").hidden = true;

  window.addEventListener("pageshow", update);
  function show(message) {
    result.textContent = message;
    result.focus();
  }
  function cancel() {
    if (!current) return;
    current.abort();
    current = null;
    fields.disabled = false;
    result.textContent = pending ? retry : "이번 요청 내용을 보내지 않았어요. 다시 확인해 주세요.";
  }
  form.oninput = cancel;
  window.addEventListener("pagehide", () => {
    cancel();
    update();
    if (pending) result.textContent = retry;
  });
  form.onsubmit = async event => {
    event.preventDefault();
    if (current || form.hidden || !effective(policy) || !form.reportValidity()
      || !japan.checked || use.checked !== policy[purpose(kind.value)].consent) return;
    if (pending && !matches(pending)) return show(changed);
    if (!scopesFor(kind.value).includes(scope.value)) return;
    const selected = checks.filter(box => box.checked).map(box => box.value);
    if (!group.hidden && !selected.length) {
      show("열람할 내용을 하나 이상 선택해 주세요.");
      checks[0].focus();
      return;
    }
    const data = pending || { kind: kind.value, scope: scope.value, email: email.value, sections: selected,
      consent: use.checked, transfer: true };
    const controller = new AbortController();
    current = controller;
    const options = { credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]) };
    fields.disabled = true;
    result.textContent = "접수 가능 여부를 확인하고 있어요.";
    const url = policy.origin + "/rights";
    let sending = false;
    try {
      const check = await fetch(url, options);
      if (!check.ok) throw Error();
      const { version, generation } = await check.json();
      const expected = await releaseVersion(policy);
      if (current !== controller) return;
      if (!matches(data)) {
        update();
        return show(pending ? retry : "입력이 달라져 요청 내용을 보내지 않았어요. 다시 확인해 주세요.");
      }
      if (version !== expected || (pending && version !== pending.version) || typeof generation !== "string" || !/^[a-f0-9]{32}$/.test(generation)
        || (pending && generation !== pending.generation) || !effective(policy)) {
        update();
        return show(pending ? "이전 요청의 접수 여부는 확인되지 않았어요. 위 이메일로 문의해 주세요."
          : "요청 내용을 보내지 않았어요. 새로고침한 뒤 안내를 다시 확인해 주세요.");
      }
      const earlier = !!pending;
      pending ??= { ...data, version, id: crypto.randomUUID(), generation };
      sending = true;
      const response = await fetch(url, { ...options, method: "POST", body: JSON.stringify(pending) });
      if (current !== controller) return;
      if (!matches(pending)) {
        update();
        return show(retry);
      }
      if (response.status === 204) {
        pending = null;
        form.reset();
        form.hidden = true;
        show("요청을 접수했어요. 담당자가 확인한 뒤 안내할 예정이에요.");
      } else if (!earlier && [400, 409, 413, 415, 429, 507].includes(response.status)) {
        pending = null;
        update();
        const refusal = {
          409: "접수 조건이 달라졌어요. 안내를 다시 확인해 주세요.",
          429: "한도를 넘었어요. 1분 뒤 다시 시도해 주세요.",
          507: "저장할 수 없어요. 위 이메일로 문의해 주세요.",
        };
        show("이번 요청은 접수되지 않았어요. " + (refusal[response.status] || "입력한 항목을 확인하거나 위 이메일로 문의해 주세요."));
      } else {
        if (response.status === 409) update();
        show(retry);
      }
    } catch {
      if (current !== controller) return;
      if (sending) show(retry);
      else show(pending ? "이번에는 본문을 보내지 않았어요. 이전 " + retry
        : "요청 내용을 보내지 않았어요. 잠시 뒤 다시 시도하거나 위 이메일로 문의해 주세요.");
    } finally {
      if (current === controller) {
        fields.disabled = false;
        current = null;
      }
    }
  };
}
