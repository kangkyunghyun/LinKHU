(() => {
  "use strict";

  const assets = "https://linkhu.nageunelab.com/assets/";
  const worker = "https://linkhu-promotions.nageunelab.workers.dev/";
  const categories = ["동아리", "행사", "학생 제작 서비스", "제휴", "기타"];
  const invite = {
    id: "local:invite", // 공개 목록의 식별자에는 콜론을 쓸 수 없다.
    url: "https://linkhu.nageunelab.com/promote/",
  };

  const kstOffset = 9 * 3600000;

  function today() {
    return new Date(Date.now() + kstOffset).toISOString().slice(0, 10);
  }

  function day(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
    const ms = Date.parse(value);
    return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(value)
      ? ms - kstOffset : NaN;
  }

  function eligible(item, now, closed) {
    if (!item || typeof item.id !== "string" || !/^[a-z0-9-]{1,64}$/.test(item.id)
      || closed.includes(item.id) || !categories.includes(item.category)
      || typeof item.title !== "string" || !item.title.trim() || item.title.length > 16
      || typeof item.image !== "string" || !/^[a-z0-9-]{1,64}\.(png|jpe?g)$/.test(item.image)
      || typeof item.url !== "string" || !/^https:\/\/[^/]/i.test(item.url) || /[\s\\]/.test(item.url)
      || item.url.length > 1024 || !URL.canParse(item.url)) return false;

    const link = new URL(item.url);
    const destination = link.origin + link.pathname.replace(/\/{2,}/g, "/");
    if (destination === invite.url || destination + "/" === invite.url || destination === invite.url + "index.html") return false;
    return !link.username && !link.password && day(item.start) <= now
      && now < day(item.end) + 86400000;
  }

  function shuffle(items, random = Math.random) {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
    return items;
  }

  function request(path, remote) {
    return fetch((remote ? worker : assets) + path, {
      credentials: "omit", referrerPolicy: "no-referrer", redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
  }

  async function loadImage(item) {
    if (item === invite) {
      return document.getElementById("promotion-invite-template").content.firstElementChild.cloneNode(true);
    }
    const response = await request("promotions/" + item.image, item.remote);
    if (!response.ok) return;
    const blob = await response.blob();
    if (!["image/png", "image/jpeg"].includes(blob.type) || blob.size > 2097152) return;
    const img = new Image();
    img.alt = (item.category === "제휴" ? "광고 " : "") + item.title;
    img.src = URL.createObjectURL(blob);
    try {
      await img.decode();
      if (img.naturalWidth !== 4 * img.naturalHeight || img.naturalWidth > 4096) return;
      return img;
    } finally {
      URL.revokeObjectURL(img.src);
    }
  }

  const dismissalPrefix = "dismissedPromotion:";

  async function show() {
    const box = document.getElementById("promotion");
    const link = document.getElementById("promotion-link");
    const toggle = document.getElementById("promotion-toggle");
    const dismiss = document.getElementById("promotion-dismiss");
    const closed = new Set();
    let pending = {};
    const broken = [];
    function active(item) {
      if (!item || (item !== invite && !eligible(item, Date.now(), broken))) return false;
      return !closed.has(dismissalPrefix + today() + ":" + item.id);
    }
    const slides = [];
    async function collect(remote) {
      const response = await request(remote ? "promotions" : "promotions.json", remote);
      if (!response.ok) return;
      const items = await response.json();
      if (!Array.isArray(items)) return;
      for (const item of items) {
        if (!eligible(item, Date.now(), [])) continue;
        if (remote && (!/^p-[0-9a-f]{32}$/.test(item.id) || item.image !== item.id + ".png")) continue;
        slides.push({ ...item, remote });
      }
    }
    let current;
    // 첫 조회 도중 다른 팝업이 저장한 키도 유지한다.
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      for (const [key, change] of Object.entries(changes)) {
        if (!key.startsWith(dismissalPrefix) || change.newValue !== true || closed.has(key)) continue;
        closed.add(key);
        if (!current || box.hidden) continue;
        if (active(current)) schedule();
        else {
          clearTimeout(expiry);
          box.hidden = true;
          move(1);
        }
      }
    });
    const local = chrome.storage.local;
    const keys = local.getKeys ? await local.getKeys() : Object.keys(await local.get(null));
    const start = dismissalPrefix + today() + ":";
    const stale = [];
    for (const key of keys) {
      if (key.startsWith(start)) closed.add(key);
      else if (key === "dismissedPromotions" || (key.startsWith(dismissalPrefix) && key < start)) stale.push(key);
    }
    if (stale.length) local.remove(stale).catch(() => {});

    // Give both feeds a chance in the initial shuffle without blocking on a slow origin.
    const feeds = box.dataset.enabled === "true"
      ? Promise.allSettled([collect(false), collect(true)]) : null;
    if (feeds) await Promise.race([feeds, new Promise((resolve) => setTimeout(resolve, 250))]);
    // 자정을 넘긴 팝업에서도 닫은 항목을 다시 고를 수 있도록 후보에 남긴다.
    slides.push(invite);
    shuffle(slides);

    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    let stopped = false;
    let rotation;
    let expiry;
    let loading = false;
    let sliding = false;
    let drag;
    let preventClick = false;

    function paused() {
      return stopped || reduced.matches || document.hidden || drag || box.matches(":hover, :focus-within");
    }

    function schedule() {
      clearTimeout(rotation);
      toggle.hidden = reduced.matches || !slides.some((item) => item !== current && active(item));
      if (!loading && !toggle.hidden && !paused()) {
        rotation = setTimeout(() => move(1, true), 5000);
      }
    }

    function expire() {
      if (current === invite) return;
      const remaining = day(current.end) + 86400000 - Date.now();
      if (remaining > 0) {
        expiry = setTimeout(expire, Math.min(remaining, 2147483647));
      } else {
        box.hidden = true;
        move(1);
      }
    }

    async function slide(img, direction) {
      const old = link.firstElementChild;
      if (!old || box.hidden || reduced.matches) return;
      sliding = true;
      link.append(img);
      const options = { duration: 320, easing: "ease-in-out", fill: "both" };
      const offset = (x) => ({ transform: "translateX(" + x * 100 + "%)" });
      const out = old.animate([offset(0), offset(-direction)], options);
      const enter = img.animate([offset(direction), offset(0)], options);
      await Promise.allSettled([out.finished, enter.finished]);
      out.cancel();
      enter.cancel();
      sliding = false;
    }

    // 목록만 섞고, 실제로 보여줄 이미지 한 장씩만 요청한다.
    async function move(direction, automatic = false) {
      if (loading || (automatic && paused())) return;
      loading = true;
      clearTimeout(rotation);
      try {
        const from = slides.indexOf(current);
        for (let i = 1; i <= slides.length; i++) {
          const next = slides[(from + i * direction + slides.length) % slides.length];
          if (next === current || !active(next)) continue;
          const img = await loadImage(next).catch(() => null);
          if (!img) {
            broken.push(next.id);
            continue;
          }
          if (automatic && !box.hidden && paused()) return;
          if (!active(next)) continue;
          await slide(img, direction);
          if (!active(next)) {
            img.remove();
            continue;
          }
          current = next;
          link.replaceChildren(img);
          link.href = next.url;
          box.hidden = false;
          clearTimeout(expiry);
          expire();
          return;
        }
        if (!active(current)) box.hidden = true;
      } finally {
        loading = false;
        schedule();
      }
    }

    link.addEventListener("pointerdown", (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      preventClick = sliding;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
      link.setPointerCapture(event.pointerId);
      schedule();
    });
    link.addEventListener("pointermove", (event) => {
      if (drag?.id === event.pointerId && Math.abs(event.clientX - drag.x) > 8) preventClick = true;
    });
    link.addEventListener("pointerup", (event) => {
      if (drag?.id !== event.pointerId) return;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      drag = null;
      if (Math.abs(dx) >= 24 && Math.abs(dx) > Math.abs(dy)) {
        preventClick = true;
        move(dx < 0 ? 1 : -1);
      }
      schedule();
    });
    link.addEventListener("lostpointercapture", () => {
      drag = null;
      schedule();
    });
    function guard(event) {
      if (sliding || !active(current) || (event.detail && preventClick)) event.preventDefault();
      preventClick = false;
    }
    link.addEventListener("click", guard);
    link.addEventListener("auxclick", guard);
    link.addEventListener("keydown", (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      move(event.key === "ArrowLeft" ? -1 : 1);
    });
    async function saveDismissal(id) {
      const prefix = dismissalPrefix + today() + ":";
      const key = prefix + id;
      closed.add(key);
      // 같은 날 아직 저장되지 않은 항목도 다시 보낸다.
      const batch = { [key]: true };
      for (const entry of Object.keys(pending)) {
        if (entry.startsWith(prefix)) batch[entry] = true;
      }
      pending = batch;
      const status = document.getElementById("promotion-status");
      try {
        await local.set(batch);
        if (pending !== batch) return;
        pending = {};
        status.textContent = "";
      } catch {
        if (pending === batch) status.textContent = "닫기 설정을 저장하지 못해 다음에 다시 보일 수 있어요.";
      }
    }

    dismiss.addEventListener("click", () => {
      if (sliding || box.hidden) return;
      // 팝업이 닫히기 전에 조회나 잠금 대기 없이 저장을 요청한다.
      saveDismissal(current.id);
      clearTimeout(expiry);
      box.hidden = true;
      document.getElementById("promote-link").focus();
      move(1);
    });
    toggle.addEventListener("click", () => {
      stopped = !stopped;
      toggle.textContent = stopped ? "자동 넘김 켜기" : "자동 넘김 멈추기";
      schedule();
    });
    for (const name of ["pointerenter", "pointerleave", "focusin", "focusout"]) {
      box.addEventListener(name, schedule);
    }
    document.addEventListener("visibilitychange", schedule);
    reduced.addEventListener("change", schedule);
    const initialCount = slides.length;
    await move(1);
    await feeds;
    if (slides.length > initialCount) {
      slides.push(...shuffle(slides.splice(initialCount)));
      if (box.hidden) await move(1);
      else schedule();
    }
  }

  if (typeof module !== "undefined") module.exports = { eligible, shuffle, show };
  else show().catch(() => {}); // 선택 영역 실패는 바로가기와 독립적이다.
})();
