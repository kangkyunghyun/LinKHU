const test = require("node:test");
const assert = require("node:assert/strict");

const Feedback = require("../src/feedback");

test("feedback stays disabled until the form is configured", () => {
  assert.equal(Feedback.isConfigured({ formUrl: "", messageEntry: "" }), false);
  assert.equal(
    Feedback.isConfigured({
      formUrl: "https://docs.google.com/forms/d/e/FORM/formResponse",
      messageEntry: "",
    }),
    false,
  );
  assert.equal(
    Feedback.isConfigured({
      formUrl: "https://docs.google.com/forms/d/e/FORM/formResponse",
      messageEntry: "entry.123456789",
    }),
    true,
  );
});

test("feedback submission targets the configured form entry", () => {
  const { url, body } = Feedback.createSubmission("팝업이 열리지 않아요", "", "오류 제보", {
    formUrl: "https://docs.google.com/forms/d/e/FORM/formResponse",
    messageEntry: "entry.123456789",
  });

  assert.equal(url, "https://docs.google.com/forms/d/e/FORM/formResponse");
  assert.equal(body.get("entry.123456789"), "팝업이 열리지 않아요");
});

test("feedback submission includes email only when entry is configured", () => {
  const config = {
    formUrl: "https://docs.google.com/forms/d/e/FORM/formResponse",
    messageEntry: "entry.123456789",
    emailEntry: "entry.987654321",
  };

  const withEmail = Feedback.createSubmission("문의", "khu@khu.ac.kr", "기타", config);
  assert.equal(withEmail.body.get("entry.987654321"), "khu@khu.ac.kr");

  const withoutEmail = Feedback.createSubmission("문의", "", "기타", config);
  assert.equal(withoutEmail.body.has("entry.987654321"), false);

  const noEmailEntry = Feedback.createSubmission("문의", "khu@khu.ac.kr", "기타", {
    formUrl: config.formUrl,
    messageEntry: config.messageEntry,
    emailEntry: "",
  });
  assert.equal([...noEmailEntry.body.keys()].length, 1);
});

test("feedback sends the selected type separately without changing the message", () => {
  const config = {
    formUrl: "https://docs.google.com/forms/d/e/FORM/formResponse",
    messageEntry: "entry.message",
    typeEntry: "entry.type",
  };
  for (const type of Feedback.FEEDBACK_TYPES) {
    const { body } = Feedback.createSubmission("문의 원문", "", type, config);
    assert.equal(body.get(config.messageEntry), "문의 원문");
    assert.equal(body.get(config.typeEntry), type);
  }
  const noType = Feedback.createSubmission("문의 원문", "", "", config);
  assert.equal(noType.body.has(config.typeEntry), false);
  const noEntry = Feedback.createSubmission("문의 원문", "", "기타", {
    ...config, typeEntry: "",
  });
  assert.deepEqual([...noEntry.body.entries()], [["entry.message", "문의 원문"]]);
});

test("the consent categories match the Firefox manifest declaration", () => {
  const manifest = require("../src/manifest.json");
  const declared = manifest.browser_specific_settings.gecko.data_collection_permissions;
  assert.deepEqual(declared.required, ["none"]);
  assert.deepEqual(
    [...declared.optional].sort(),
    Object.values(Feedback.DATA_COLLECTION).sort(),
  );
});

test("the message always needs consent and the email adds its own category", () => {
  assert.deepEqual(Feedback.dataCollectionFor(""), ["personalCommunications"]);
  assert.deepEqual(Feedback.dataCollectionFor("khu@khu.ac.kr"), [
    "personalCommunications",
    "personallyIdentifyingInfo",
  ]);
});

test("built-in consent is used only where getAll reports data_collection", async () => {
  assert.equal(await Feedback.detectDataConsent({}), null);
  const chromeLike = { browser: { permissions: { getAll: async () => ({ permissions: [] }) } } };
  assert.equal(await Feedback.detectDataConsent(chromeLike), null);
  const failing = { browser: { permissions: { getAll: async () => { throw new Error("x"); } } } };
  assert.equal(await Feedback.detectDataConsent(failing), null);
  const firefoxPermissions = { getAll: async () => ({ permissions: [], data_collection: [] }) };
  assert.equal(
    await Feedback.detectDataConsent({ browser: { permissions: firefoxPermissions } }),
    firefoxPermissions,
  );
});

test("consent requests the categories for this send and reports the answer", async () => {
  assert.equal(await Feedback.requestDataConsent(null, "khu@khu.ac.kr"), true);

  const requests = [];
  const answering = (answer) => ({
    request: async (query) => {
      requests.push(query);
      return answer;
    },
  });
  assert.equal(await Feedback.requestDataConsent(answering(true), ""), true);
  assert.equal(await Feedback.requestDataConsent(answering(false), "khu@khu.ac.kr"), false);
  assert.deepEqual(requests, [
    { data_collection: ["personalCommunications"] },
    { data_collection: ["personalCommunications", "personallyIdentifyingInfo"] },
  ]);

  const originalError = console.error;
  console.error = () => {};
  try {
    const throwing = { request: async () => { throw new Error("not a user action"); } };
    assert.equal(await Feedback.requestDataConsent(throwing, ""), false);
  } finally {
    console.error = originalError;
  }
});
