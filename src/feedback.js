// 문의 전송 설정. docs/spec/5-CONTRACT.md §5-4의 조건대로 Google Form을 만든 뒤
// 폼 주소와 본문 필드를 채우면 팝업/설정 페이지의 문의 기능이 활성화된다.
// Google Forms 전송 주소는 공개돼도 안전하므로 확장 소스에 그대로 둔다.
const FEEDBACK_CONFIG = {
  formUrl:
    "https://docs.google.com/forms/d/e/1FAIpQLSei30Rr122YHmLlixTDEaWtUPY_pM-EQ20kBMLvyu-52Q6IZQ/formResponse",
  // 문의 내용 장문형 질문의 entry ID
  messageEntry: "entry.1096769292",
  // 답변 받을 이메일 단답형 질문의 entry ID. 비워두면 이메일 입력란이 표시되지 않는다.
  emailEntry: "entry.491031779",
  typeEntry: "entry.275621407",
};

const FEEDBACK_TYPES = ["오류 제보", "기능 건의", "기타"];

// Firefox 내장 데이터 수집 동의에서 문의하기가 보내는 개인 데이터 분류(스펙 6-1-7).
// 매니페스트의 data_collection_permissions.optional과 같은 값이어야 한다.
const DATA_COLLECTION = {
  message: "personalCommunications",
  email: "personallyIdentifyingInfo",
};

const CONSENT_DECLINED = "전송에 동의하지 않아 보내지 않았습니다. GitHub 이슈로도 남길 수 있습니다.";
const CONSENT_DECLINED_WITH_EMAIL =
  "전송에 동의하지 않아 보내지 않았습니다. 이메일을 지우면 문의 내용만 보낼 수 있습니다.";

const Feedback = {
  FEEDBACK_TYPES,
  DATA_COLLECTION,
  CONSENT_DECLINED,
  CONSENT_DECLINED_WITH_EMAIL,
  isConfigured(config = FEEDBACK_CONFIG) {
    return Boolean(config.formUrl && config.messageEntry);
  },

  createSubmission(message, email, type, config = FEEDBACK_CONFIG) {
    const body = new URLSearchParams({ [config.messageEntry]: message });
    if (email && config.emailEntry) {
      body.set(config.emailEntry, email);
    }
    if (type && config.typeEntry) {
      body.set(config.typeEntry, type);
    }
    return { url: config.formUrl, body };
  },

  // Google Forms는 CORS 응답 헤더를 주지 않으므로 no-cors로 보내고,
  // 네트워크 오류가 없으면 전송된 것으로 간주한다.
  async submit(message, email, type) {
    const { url, body } = this.createSubmission(message, email, type);
    await fetch(url, { method: "POST", mode: "no-cors", body });
  },

  // 이번 전송에 필요한 동의 분류. 문의 내용은 늘, 이메일은 적었을 때만 더한다.
  dataCollectionFor(email) {
    return email ? [DATA_COLLECTION.message, DATA_COLLECTION.email] : [DATA_COLLECTION.message];
  },

  // 내장 동의를 지원하는 Firefox면 permissions API를, Chrome과 Whale이면 null을 돌려준다.
  // 지원 여부는 getAll() 결과에 data_collection 키가 있는지로 가린다.
  async detectDataConsent(scope = globalThis) {
    const permissions = scope.browser && scope.browser.permissions;
    if (!permissions || typeof permissions.getAll !== "function") return null;
    try {
      const granted = await permissions.getAll();
      return granted && "data_collection" in granted ? permissions : null;
    } catch (error) {
      return null;
    }
  },

  // 동의 요청은 사용자 동작 처리기 안에서만 할 수 있어, 보내기 처리에서 다른 비동기
  // 작업보다 먼저 부른다. 이미 허용한 분류는 창 없이 통과한다. 지원하지 않으면 바로 통과.
  async requestDataConsent(permissions, email) {
    if (!permissions) return true;
    try {
      return await permissions.request({ data_collection: this.dataCollectionFor(email) });
    } catch (error) {
      console.error("데이터 수집 동의 요청 실패:", error);
      return false;
    }
  },
};

// 팝업과 설정 페이지가 같은 요소 id를 사용하므로 한 곳에서 와이어링한다.
function initFeedbackForm() {
  const toggle = document.getElementById("feedback-toggle");
  const panel = document.getElementById("feedback-panel");
  const typeContainer = document.getElementById("feedback-type");
  const messageInput = document.getElementById("feedback-message");
  const emailInput = document.getElementById("feedback-email");
  const sendBtn = document.getElementById("feedback-send");
  const status = document.getElementById("feedback-status");

  if (!toggle || !panel || !typeContainer || !messageInput || !sendBtn || !status) {
    return;
  }

  let selectedType = "";
  const typeButtons = FEEDBACK_TYPES.map((type) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "filter-chip";
    button.textContent = type;
    button.setAttribute("aria-pressed", "false");
    button.addEventListener("click", () => {
      selectedType = type;
      typeButtons.forEach((chip) => {
        chip.setAttribute("aria-pressed", String(chip === button));
      });
    });
    return button;
  });
  typeContainer.replaceChildren(...typeButtons);

  // 동의 지원 여부는 미리 알아 둔다. 보내기를 누른 뒤에 알아보면 그 사이 사용자 동작이 끊긴다.
  let consentApi = null;
  Feedback.detectDataConsent().then((api) => {
    consentApi = api;
  });

  // 이메일 질문(entry)이 연결된 경우에만 입력란을 보여준다.
  if (emailInput) {
    emailInput.hidden = !FEEDBACK_CONFIG.emailEntry;
  }

  toggle.addEventListener("click", () => {
    panel.hidden = !panel.hidden;
    if (!panel.hidden) messageInput.focus();
  });

  sendBtn.addEventListener("click", async () => {
    if (!selectedType) {
      status.textContent = "문의 유형을 골라주세요.";
      return;
    }

    const message = messageInput.value.trim();
    if (!message) {
      status.textContent = "문의 내용을 입력해주세요.";
      return;
    }

    const email =
      emailInput && !emailInput.hidden ? emailInput.value.trim() : "";
    if (email && !email.includes("@")) {
      status.textContent = "이메일 주소를 확인해주세요.";
      return;
    }

    if (!Feedback.isConfigured()) {
      status.textContent =
        "문의 채널이 아직 준비되지 않았습니다. 잠시 후 다시 시도해주세요.";
      return;
    }

    // 이 처리기의 첫 비동기 호출이어야 한다(스펙 6-1-7).
    const consented = await Feedback.requestDataConsent(consentApi, email);
    if (!consented) {
      status.textContent = email ? CONSENT_DECLINED_WITH_EMAIL : CONSENT_DECLINED;
      return;
    }

    sendBtn.disabled = true;
    typeButtons.forEach((button) => {
      button.disabled = true;
    });
    status.textContent = "전송 중...";

    try {
      await Feedback.submit(message, email, selectedType);
      messageInput.value = "";
      selectedType = "";
      typeButtons.forEach((button) => button.setAttribute("aria-pressed", "false"));
      status.textContent = "전송되었습니다. 소중한 의견 감사합니다!";
    } catch (error) {
      console.error("문의 전송 실패:", error);
      status.textContent = "전송에 실패했습니다. 잠시 후 다시 시도해주세요.";
    } finally {
      sendBtn.disabled = false;
      typeButtons.forEach((button) => {
        button.disabled = false;
      });
    }
  });
}

if (typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", initFeedbackForm);
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = Feedback;
}
