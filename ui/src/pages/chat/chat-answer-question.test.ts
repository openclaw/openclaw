import { expect, it } from "vitest";
import { questionForAnswer } from "./chat-answer-question.ts";

const answer = {
  role: "assistant",
  content: "Survey results",
  __openclaw: { id: "result", runId: "river" },
};
const inputMeta = { id: "correct", idempotencyKey: "river:user", senderId: "sam" };
const question = {
  role: "user",
  content: "Which stations?",
  __openclaw: inputMeta,
};
const unrelated = {
  role: "user",
  content: "Which route?",
  __openclaw: { id: "other", idempotencyKey: "park:user", senderId: "lee" },
};

it("matches the submitted question rather than the closest participant", () => {
  expect(questionForAnswer([question, unrelated, answer], answer)).toBe("correct");
  expect(questionForAnswer([unrelated, answer, question], answer)).toBeUndefined();
});

it("honors a specific reply instead of a different same-run question", () => {
  const reply = { ...answer, __openclaw: { ...answer["__openclaw"], replyToId: "other" } };
  expect(questionForAnswer([unrelated, question, reply], reply)).toBe("other");
  expect(questionForAnswer([question, reply], reply)).toBeUndefined();
});

it.each([
  { ...question, display: false },
  {
    ...question,
    __openclaw: {
      ...inputMeta,
      transcriptPosition: { source: "different-branch", rawSeq: 1 },
    },
  },
  { ...question, provenance: { kind: "inter_session" } },
  { ...question, __openclaw: { ...inputMeta, steerTargetRunId: "river" } },
  { ...question, __openclaw: { ...inputMeta, importedFrom: "external" } },
  { ...question, __openclaw: { ...inputMeta, id: undefined } },
])("never links an unavailable or indirect input (%#)", (input) => {
  expect(questionForAnswer([input, answer], answer)).toBeNull();
});

it("links only the visible entry ID when the question has been shortened", () => {
  const preview = {
    ...question,
    content: "Visible preview",
    __openclaw: { ...inputMeta, truncated: true, reason: "display-cap" },
  };
  expect(questionForAnswer([preview, answer], answer)).toBe("correct");
});

it("declines ambiguous and interrupted replies", () => {
  expect(
    questionForAnswer(
      [question, { ...question, __openclaw: { ...inputMeta, id: "second" } }, answer],
      answer,
    ),
  ).toBeNull();
  expect(questionForAnswer([question], { ...answer, stopReason: "aborted" })).toBeNull();
  expect(questionForAnswer([question], { ...answer, __openclaw: { id: "unknown" } })).toBeNull();
});
