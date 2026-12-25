import { Value } from "typebox/value";
import { expect, it } from "vitest";
import { AskUserToolSchema, normalizeAskUserParams } from "./ask-user-tool-normalization.js";
import { createDeploymentQuestion } from "./ask-user-tool.test-support.js";

const question = createDeploymentQuestion("Deployment target");
const validArgs = { questions: [question] };
const withQuestion = (overrides: Partial<typeof question>) => ({
  questions: [{ ...question, ...overrides }],
});

it("accepts question and manual-step text longer than 140 characters without truncation", () => {
  const text = `Which of these documented deployment approaches should we use? ${"Additional decision context. ".repeat(8)}[Details](https://example.test/docs)`;
  expect(normalizeAskUserParams(withQuestion({ question: text })).questions[0]?.question).toBe(
    text,
  );
  const action = {
    reason: "The external browser still requires a manual sign-in. ".repeat(4).trim(),
    instructions: "Complete the supported sign-in step in the existing browser. ".repeat(8).trim(),
    url: "https://example.test/sign-in",
  };
  const result = normalizeAskUserParams({ requiredAction: action });
  expect(result.requiredAction).toBe(true);
  expect(result.questions[0]?.question).toBe(
    `${action.reason}\n\n${action.instructions}\n\n${action.url}`,
  );
});

it("normalizes headers, forces free text, and clamps timeout", () => {
  const normalized = normalizeAskUserParams({ ...validArgs, timeoutSeconds: 5 });

  expect(normalized.timeoutSeconds).toBe(30);
  expect(normalized.questions[0]).toMatchObject({
    questionId: "deploy_target",
    header: "Deployment t",
    isOther: true,
  });
  expect(normalizeAskUserParams({ ...validArgs, timeoutSeconds: 9_999 }).timeoutSeconds).toBe(
    3_600,
  );
  expect(Value.Check(AskUserToolSchema, validArgs)).toBe(true);
  expect(
    Value.Check(AskUserToolSchema, {
      questions: [{ ...question, isSecret: true }],
    }),
  ).toBe(false);
  expect(normalized.questions[0]).not.toHaveProperty("isSecret");
});

it("explains selectable choices and automatic free text in the model-visible schema", () => {
  const { questions, requiredAction } = AskUserToolSchema.properties;
  expect(questions).toHaveProperty("description", expect.stringContaining("one question"));
  expect(requiredAction).toHaveProperty(
    "description",
    expect.stringContaining("Verify the result"),
  );
  const options = questions.items.properties.options;
  expect(options).toHaveProperty("description", expect.stringContaining("(Recommended)"));
  expect(options).toHaveProperty("description", expect.stringContaining("Free-text answers"));
});

it.each([
  ["empty questions", { questions: [] }, "model-facing question contract"],
  [
    "too many questions",
    { questions: Array.from({ length: 4 }, () => question) },
    "model-facing question contract",
  ],
  [
    "too few options",
    withQuestion({ options: [{ label: "Only" }] }),
    "model-facing question contract",
  ],
  ["duplicate ids", { questions: [question, question] }, "duplicate question id 'deploy_target'"],
  ["invalid id", withQuestion({ id: "Deploy Target" }), "model-facing question contract"],
  ["blank normalized header", withQuestion({ header: "   " }), "model-facing display contract"],
  [
    "long normalized option label",
    withQuestion({ options: [{ label: "x".repeat(65) }, { label: "Production" }] }),
    "model-facing display contract",
  ],
  [
    "duplicate normalized option labels",
    withQuestion({ options: [{ label: "Staging" }, { label: " staging " }] }),
    "duplicate option label",
  ],
])("rejects %s", (_name, args, error) => {
  expect(() => normalizeAskUserParams(args)).toThrow(error);
});

it("represents a required manual step through the existing attributed question contract", () => {
  const result = normalizeAskUserParams({
    requiredAction: {
      reason: "The desktop is waiting for a manual device step.",
      instructions: "Complete the visible step, then return for a fresh check.",
      url: "https://example.test/manual-step",
      desktop: { source: { kind: "environment", environmentId: "worker:manual-step" } },
    },
  });
  expect(result).toMatchObject({
    requiredAction: true,
    questions: [
      {
        questionId: "required_action",
        header: "Manual step",
        url: "https://example.test/manual-step",
        desktop: { source: { kind: "environment", environmentId: "worker:manual-step" } },
        isOther: false,
        options: [{ label: "Ready to recheck" }, { label: "Stop this task" }],
      },
    ],
  });
  expect(result.questions[0]?.question).toContain("manual device step");
});

it.each([
  { kind: "host" },
  { kind: "node", nodeId: "exact-node" },
  { kind: "environment", environmentId: "exact-environment" },
])("preserves the exact selected desktop source: %j", (source) => {
  const result = normalizeAskUserParams({
    requiredAction: {
      reason: "Blocked",
      instructions: "Complete the visible manual step",
      desktop: { source },
    },
  });
  expect(result.questions[0]?.desktop?.source).toEqual(source);
});

it.each([
  ...[
    { kind: "other" },
    { kind: "host", nodeId: "unexpected" },
    { kind: "node", nodeId: "" },
    { kind: "node", nodeId: " " },
    { kind: "node" },
    { kind: "environment", environmentId: " " },
    { kind: "environment", environmentId: "" },
  ].map((source) => ({
    requiredAction: {
      reason: "Blocked",
      instructions: "Complete the manual step",
      desktop: { source },
    },
  })),
  {
    requiredAction: {
      reason: "Blocked",
      instructions: "Do the manual step",
      url: "javascript:alert(1)",
    },
  },
  {
    requiredAction: {
      reason: "Blocked",
      instructions: "Do the manual step",
      url: "https://user:***@example.test/",
    },
  },
  {
    questions: [question],
    requiredAction: { reason: "Blocked", instructions: "Do the manual step" },
  },
  { requiredAction: { reason: " ", instructions: "Do the manual step" } },
])("does not offer an invalid or ambiguous recovery action: %j", (args) => {
  expect(() => normalizeAskUserParams(args)).toThrow();
});
