import { approvedRights, effective, kinds, purpose, scopes, sections } from "./policy.mjs";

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
  for (const value of scopes) scope.add(new Option(value, value));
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
  get("reply").textContent = policy.reply;
  get("terms").textContent = `보내기를 누르면 일본의 ${policy.recipient}(${policy.contact})에 HTTPS로 전송합니다. 먼저 접속 IP와 요청 경로 등 연결 정보를 보내 접수 가능 여부를 확인하고, 확인 후 종류·대상·열람 선택·회신 주소와 중복 방지값·동의 기록을 보내 요청을 접수하고 처리합니다. ${policy.retention} ${policy.copies}`;
  function update() {
    group.hidden = kind.value !== "열람";
    if (group.hidden) for (const box of checks) box.checked = false;
    const selected = kind.value && policy[purpose(kind.value)];
    get("basis").textContent = [selected?.basis, policy.connection.basis].filter(Boolean).join(" ");
    use.required = !!selected?.consent || policy.connection.consent;
    get("use-label").hidden = !use.required;
    use.checked = japan.checked = false;
  }
  kind.onchange = scope.onchange = update;
  email.oninput = group.onchange = update;
  update();
  fields.disabled = form.hidden = false;
  get("closed").hidden = true;

  window.addEventListener("pageshow", update);
  let current;
  let pending;
  const retry = "접수 여부를 확인하지 못했어요. 이 화면에서 내용을 그대로 두고 잠시 뒤 다시 보내거나 위 이메일로 문의해 주세요.";
  function show(message) {
    result.textContent = message;
    result.focus();
  }
  window.addEventListener("pagehide", () => {
    current?.abort();
    current = null;
    fields.disabled = false;
    update();
    if (!form.hidden) result.textContent = pending ? retry : "";
  });
  form.onsubmit = async event => {
    event.preventDefault();
    if (current || form.hidden || !effective(policy) || !form.reportValidity()
      || !japan.checked || (use.required && !use.checked)) return;
    const selected = checks.filter(box => box.checked).map(box => box.value);
    if (!group.hidden && !selected.length) {
      show("열람할 내용을 하나 이상 선택해 주세요.");
      checks[0].focus();
      return;
    }
    const data = { kind: kind.value, scope: scope.value, email: email.value, sections: selected,
      version: policy.version, consent: use.checked, transfer: true };
    const controller = new AbortController();
    current = controller;
    const options = { credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]) };
    fields.disabled = true;
    result.textContent = "접수 가능 여부를 확인하고 있어요.";
    const url = policy.origin + "/rights";
    try {
      const check = await fetch(url, options);
      if (!check.ok) throw Error();
      const { version, generation } = await check.json();
      if (current !== controller) return;
      if (!japan.checked || use.checked !== data.consent || kind.value !== data.kind || scope.value !== data.scope
        || email.value !== data.email || checks.some(box => !!box.checked !== selected.includes(box.value))) {
        update();
        return show(pending ? retry : "입력이 달라져 요청 내용을 보내지 않았어요. 다시 확인해 주세요.");
      }
      if (version !== policy.version || typeof generation !== "string" || !/^[a-f0-9]{32}$/.test(generation)
        || (pending && generation !== pending.generation) || !effective(policy)) {
        update();
        return show(pending ? "이전 요청의 접수 여부는 확인되지 않았어요. 위 이메일로 문의해 주세요."
          : "요청 내용을 보내지 않았어요. 새로고침한 뒤 안내를 다시 확인해 주세요.");
      }
      const earlier = !!pending;
      pending ??= { id: crypto.randomUUID(), generation };
      const response = await fetch(url, { ...options, method: "POST", body: JSON.stringify({ ...data, ...pending }) });
      if (current !== controller) return;
      if (response.status === 204) {
        pending = null;
        form.reset();
        form.hidden = true;
        show("요청을 접수했어요. 담당자가 확인한 뒤 안내할 예정이에요.");
      } else if (response.status === 409) {
        update();
        show("접수를 확인할 수 없어요. 다시 보내기 전에 위 이메일로 문의해 주세요.");
      } else if (!earlier && [400, 413, 415, 429].includes(response.status)) {
        pending = null;
        show(response.status === 429 ? "이번 요청은 한도를 넘어 접수되지 않았어요. 1분 뒤 다시 시도해 주세요."
          : "이번 요청은 접수되지 않았어요. 입력한 항목을 확인하거나 위 이메일로 문의해 주세요.");
      } else show(retry);
    } catch {
      if (current === controller) show(pending ? retry : "요청 내용을 보내지 않았어요. 잠시 뒤 다시 시도하거나 위 이메일로 문의해 주세요.");
    } finally {
      if (current === controller) {
        fields.disabled = false;
        current = null;
      }
    }
  };
}
