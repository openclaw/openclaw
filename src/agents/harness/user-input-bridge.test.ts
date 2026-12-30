import { describe, expect, it } from "vitest";
import {
  buildAgentHarnessQuestionPromptPayload,
  buildAgentHarnessUserInputAnswers,
  buildPendingQuestionAnswers,
  formatAgentHarnessUserInputPrompt,
} from "./user-input-bridge.js";
import type { AgentHarnessUserInputQuestion } from "./user-input-types.js";

const question = (
  id: string,
  header: string,
  labels: string[] = [],
): AgentHarnessUserInputQuestion => ({
  id,
  header,
  question: `${header}?`,
  isOther: true,
  options: labels.map((label) => ({ label })),
});

const decision = [
  question("ruling", "Ruling", ["Deny", "Allow"]),
  question("authorization", "Authorization", ["Approved", "Deferred"]),
];
const unanswered = { ruling: [], authorization: [] };

const promptText = (questions: AgentHarnessUserInputQuestion[]) =>
  buildAgentHarnessQuestionPromptPayload({ questionId: "ask_1", questions }).text;

describe.each([
  { reader: "harness questions", isAskUser: false },
  { reader: "ask_user", isAskUser: true },
])("replies to several $reader", ({ isAskUser }) => {
  const buildAnswers = (questions: AgentHarnessUserInputQuestion[], reply: string) =>
    buildPendingQuestionAnswers(questions, reply, isAskUser);

  it.each([
    {
      name: "binds labels in any order",
      questions: decision,
      reply: "question  2 = Approved\r\n\r\nQuestion 1 : Deny",
      expected: { ruling: ["Deny"], authorization: ["Approved"] },
    },
    {
      name: "leaves an unlabeled question unanswered",
      questions: decision,
      reply: "Question 2: Approved",
      expected: { ruling: [], authorization: ["Approved"] },
    },
    {
      name: "leaves a question labeled twice unanswered",
      questions: decision,
      reply: "Question 1: Deny\nQuestion 1: Allow\nQuestion 2: Approved",
      expected: { ruling: [], authorization: ["Approved"] },
    },
    {
      name: "asks again when a label names no question",
      questions: decision,
      reply: "Question 1: Deny\nQuestion 2: Approved\nQuestion 3: Deny",
      expected: unanswered,
    },
    {
      name: "asks again when only some lines have labels",
      questions: decision,
      reply: "Question 1: Deny\nnot today\nQuestion 2: Approved",
      expected: unanswered,
    },
    {
      name: "asks again for bare numbers in reverse",
      questions: decision,
      reply: "2. Approved\n1. Deny",
      expected: unanswered,
    },
    {
      name: "asks again for a bare number without text",
      questions: decision,
      reply: "1.\n2. Approved",
      expected: unanswered,
    },
    {
      name: "keeps options that are bare numbers",
      questions: [question("first", "First", ["1.", "A"]), question("second", "Second", ["2."])],
      reply: "1.\n2.",
      expected: { first: ["1."], second: ["2."] },
    },
    {
      name: "keeps complete choices starting with a number",
      questions: [
        question("low", "Risk", ["1. Low", "2. High"]),
        question("high", "Cost", ["1. Low", "2. High"]),
      ],
      reply: "1. low\n2. high",
      expected: { low: ["1. Low"], high: ["2. High"] },
    },
    {
      name: "keeps values and several choices starting with a number",
      questions: [
        { ...question("data", "Data"), options: [{ label: "Keep", value: "1. keep" }] },
        { ...question("checks", "Checks", ["1. Unit", "2. Lint"]), multiSelect: true },
      ],
      reply: "1. keep\n2. lint, 1. unit",
      expected: { data: ["1. keep"], checks: ["2. Lint", "1. Unit"] },
    },
    {
      name: "keeps complete headings starting with a number",
      questions: [question("region", "1. Region"), question("mode", "2. Mode")],
      reply: "2. Mode: Fast\n1. Region: East",
      expected: { region: ["East"], mode: ["Fast"] },
    },
    {
      name: "asks again when headings and choices disagree",
      questions: [
        question("region", "1. Region", ["1. Region: East"]),
        question("mode", "2. Mode", ["2. Mode: Fast"]),
      ],
      reply: "1. Region: East\n2. Mode: Fast",
      expected: { region: [], mode: [] },
    },
    {
      name: "asks again when one line has a heading and one is a choice",
      questions: [question("region", "1. Region"), question("mode", "Mode", ["2. Fast"])],
      reply: "1. Region: East\n2. Fast",
      expected: { region: [], mode: [] },
    },
    {
      name: "asks again when only one line is an exact option",
      questions: [question("first", "First", ["1.", "A"]), question("second", "Second", ["B"])],
      reply: "1.\n2. B",
      expected: { first: [], second: [] },
    },
    {
      name: "asks again for bare numbers under a numbered header",
      questions: [
        question("ruling", "1. Ruling", ["Deny", "Allow"]),
        question("authorization", "Authorize", ["Approved", "Deferred"]),
      ],
      reply: "2. Approved\n1. Deny",
      expected: unanswered,
    },
    {
      name: "keeps values that look like labels",
      questions: [
        {
          ...question("mode", "Mode"),
          options: [
            { label: "Draft mode", value: "Question 1: Draft" },
            { label: "Plain draft", value: "Draft" },
          ],
        },
        question("status", "Status", ["Question 2: Final", "Final"]),
      ],
      reply: "Question 1: Draft\nQuestion 2: Final",
      expected: { mode: ["Question 1: Draft"], status: ["Question 2: Final"] },
    },
    {
      name: "keeps free-text answers numbered in order",
      questions: [question("home", "Home"), question("work", "Work")],
      reply: "1.\tMain Street\n2.  Oak Avenue",
      expected: { home: ["1.\tMain Street"], work: ["2.  Oak Avenue"] },
    },
    {
      name: "asks again for free-text answers numbered out of order",
      questions: [question("home", "Home"), question("work", "Work")],
      reply: "2. Oak Avenue\n1. Main Street",
      expected: { home: [], work: [] },
    },
    {
      name: "asks for the number of an option shown with a line break",
      questions: [question("target", "Target", ["Canary\nSlow", "Canary Slow"])],
      reply: "Canary ⏎ Slow",
      expected: { target: [] },
    },
    {
      name: "asks for numbers when several options are shown with line breaks",
      questions: [
        {
          ...question("areas", "Areas", ["A\nB", "C\nD", "A ⏎ B, C ⏎ D", "Other"]),
          multiSelect: true,
        },
        question("note", "Note", ["Yes", "No"]),
      ],
      reply: "Question 1: A ⏎ B, C ⏎ D\nQuestion 2: Yes",
      expected: { areas: [], note: ["Yes"] },
    },
    {
      name: "keeps the marker outside a shown option",
      questions: [
        question("target", "Target", ["Canary\nSlow", "Use ⏎ as the separator"]),
        question("note", "Note", ["Canary\nSlow", "Other"]),
      ],
      reply: "Question 1: use ⏎ as the separator\nQuestion 2: Split at ⏎",
      expected: { target: ["Use ⏎ as the separator"], note: ["Split at ⏎"] },
    },
    {
      name: "asks for the number when an answer contains a shown option",
      questions: [
        question("target", "Target", ["Canary\nSlow (Recommended)", "Other"]),
        {
          ...question("note", "Note"),
          options: [{ label: "Staging", description: "Smoke test\nReview" }, { label: "Other" }],
        },
      ],
      reply: "Question 1: Maybe canary ⏎ slow?\nQuestion 2: Staging - Smoke test ⏎ Review",
      expected: { target: [], note: [] },
    },
    {
      name: "asks for the number when two options look alike",
      questions: [question("target", "Target", ["Canary\nSlow", "Canary ⏎ Slow"])],
      reply: "Canary ⏎ Slow",
      expected: { target: [] },
    },
    {
      name: "keeps ids, headers and colon numbers",
      questions: [
        question("region", "Location"),
        question("mode", "Mode"),
        question("note", "Note"),
      ],
      reply: "3: none\nMODE = Fast\nregion - East",
      expected: { region: ["East"], mode: ["Fast"], note: ["none"] },
    },
    {
      name: "keeps form answers as typed",
      questions: decision.map((entry) => ({ ...entry, presentation: "form" as const })),
      reply: "1. Deny\n2. Approved",
      expected: { ruling: ["1. Deny"], authorization: ["2. Approved"] },
    },
  ])("$name", ({ questions, reply, expected }) => {
    expect(buildAnswers(questions, reply).answers).toEqual(
      Object.fromEntries(Object.entries(expected).map(([id, answers]) => [id, { answers }])),
    );
  });

  it.each([
    ["Question 2", "Checks"],
    ["Question 2", "Numbered question 1"],
  ])("binds shown labels with headers %s and %s", (first, second) => {
    const questions = [
      question("first", first, ["Yes", "No"]),
      question("second", second, ["Yes", "No"]),
    ];
    const text = promptText(questions);
    const example = text.split("such as:\n")[1] ?? "";
    const labels = example.split("\n").map((line) => line.replace(/: 1$/, ""));

    expect(text).toContain(`${labels[0]}: ${first}\n`);
    expect(text).toContain(`${labels[1]}: ${second}\n`);
    expect(buildAnswers(questions, example).answers).toEqual({
      first: { answers: ["Yes"] },
      second: { answers: ["Yes"] },
    });
    expect(buildAnswers(questions, `${labels.toReversed().join(": Yes\n")}: No`).answers).toEqual({
      first: { answers: ["No"] },
      second: { answers: ["Yes"] },
    });
    expect(buildAnswers(questions, `${second}: No\n${first}: Yes`).answers).toEqual({
      first: { answers: ["Yes"] },
      second: { answers: ["No"] },
    });
  });
});

it.each([
  { name: "forms", flags: { presentation: "form" as const } },
  { name: "optional questions", flags: { allowEmpty: true } },
])("keeps the original display for $name", ({ flags }) => {
  const questions = decision.map((entry) => Object.assign({}, entry, flags));

  expect(promptText(questions)).toContain("1. Ruling\nRuling?\n1. Deny");
  expect(promptText(questions)).toContain("Reply by number or question id.");

  const card = {
    ...question("target", "Target"),
    options: [{ label: "Canary\nSlow", description: "Safe" }, { label: "Other" }],
    ...flags,
  };
  const { text, presentation } = buildAgentHarnessQuestionPromptPayload({
    questionId: "ask_1",
    questions: [card],
  });
  expect(text).toContain("1. Canary\nSlow - Safe\n2. Other");
  expect(presentation?.blocks[1]).toMatchObject({
    text: expect.stringContaining("- Canary\nSlow: Safe\n- Other"),
  });
});

it("reads option names without (Recommended) after ask_user labels", () => {
  const questions = [
    question("deploy", "Deploy", ["Staging (Recommended)", "Production"]),
    { ...question("checks", "Checks", ["Unit (Recommended)", "E2E", "Lint"]), multiSelect: true },
  ];

  expect(
    buildPendingQuestionAnswers(questions, "Question 2: unit, Lint\nQuestion 1: Staging", true)
      .answers,
  ).toEqual({
    deploy: { answers: ["Staging (Recommended)"] },
    checks: { answers: ["Unit (Recommended)", "Lint"] },
  });
});

it("checks complete choices with the reader of the question kind", () => {
  const questions = [
    question("region", "1. Region", ["East", "1. Region: East (Recommended)"]),
    question("mode", "2. Mode", ["Fast", "2. Mode: Fast (Recommended)"]),
  ].map((entry) => Object.assign(entry, { isOther: false }));
  const reply = "1. Region: East\n2. Mode: Fast";

  expect(buildPendingQuestionAnswers(questions, reply).answers).toEqual({
    region: { answers: ["East"] },
    mode: { answers: ["Fast"] },
  });
  expect(buildPendingQuestionAnswers(questions, reply, true).answers).toEqual({
    region: { answers: [] },
    mode: { answers: [] },
  });
});

it("asks again when a fixed choice list is only partly declared", () => {
  const questions = ["1. Unit", "2. Lint"].map((label, index) =>
    Object.assign(question(`checks_${index}`, "Checks", [label]), {
      isOther: false,
      multiSelect: true,
    }),
  );

  expect(buildPendingQuestionAnswers(questions, "1. Unit, other\n2. Lint").answers).toEqual({
    checks_0: { answers: [] },
    checks_1: { answers: [] },
  });
});

it.each([
  {
    isOther: false,
    labels: ["Unit", "1, 2"],
    guidance: "Reply with comma-separated option numbers or text.",
  },
  {
    isOther: true,
    labels: ["2", "1", "Unit"],
    guidance: "Reply with comma-separated option numbers or text, or your own answer.",
  },
])(
  "shows how to answer a multi-select question (isOther=$isOther)",
  ({ isOther, labels, guidance }) => {
    const checks = { ...question("checks", "Checks", labels), isOther, multiSelect: true };

    expect(promptText([checks]).endsWith(`\n${guidance}`)).toBe(true);
    expect(promptText([checks, question("note", "Note")])).toContain(
      "Question 1: 1\nQuestion 2: your answer",
    );
  },
);

it("keeps positional text for direct SDK callers", () => {
  const region = {
    ...question("region", "Region"),
    options: [
      { label: "Canada\nEast", value: "ca-east" },
      { label: "US East", value: "Canada ⏎ East" },
    ],
  };
  expect(buildAgentHarnessUserInputAnswers([region], "Canada ⏎ East").answers).toEqual({
    region: { answers: ["Canada ⏎ East"] },
  });
  expect(formatAgentHarnessUserInputPrompt(decision)).toContain("1. Ruling\n");
  expect(buildAgentHarnessUserInputAnswers(decision, "2. Allow\n1. Approved").answers).toEqual({
    ruling: { answers: ["2. Allow"] },
    authorization: { answers: ["1. Approved"] },
  });
});
