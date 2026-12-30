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
      reply: "question 2: Approved\r\n\r\nQuestion 1: Deny",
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
      name: "leaves an empty label unanswered",
      questions: decision,
      reply: "Question 1:\nQuestion 2: Approved",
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
      name: "asks again for bare numbers in order",
      questions: decision,
      reply: "1. Deny\n2. Approved",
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
      name: "keeps options starting with a number",
      questions: [
        question("data", "Data", ["1. Keep", "2. Drop"]),
        question("logs", "Logs", ["1. Drop", "2. Keep"]),
      ],
      reply: "2. Drop\n1. Drop",
      expected: { data: ["2. Drop"], logs: ["1. Drop"] },
    },
    {
      name: "binds labels before options starting with a number",
      questions: [
        question("data", "Data", ["1. Keep", "2. Drop"]),
        question("logs", "Logs", ["1. Drop", "2. Keep"]),
      ],
      reply: "Question 2: 1. Drop\nQuestion 1: 2. Drop",
      expected: { data: ["2. Drop"], logs: ["1. Drop"] },
    },
    {
      name: "keeps headers starting with a number",
      questions: [question("region", "1. Region"), question("mode", "2. Mode")],
      reply: "2. Mode: Fast\n1. Region: East",
      expected: { region: ["East"], mode: ["Fast"] },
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
      name: "leaves the second question unanswered for a lone option number",
      questions: decision,
      reply: "2",
      expected: { ruling: ["Allow"], authorization: [] },
    },
    {
      name: "keeps decimal answers positional",
      questions: [question("cpu", "CPU"), question("memory", "Memory")],
      reply: "1.5\n2.5",
      expected: { cpu: ["1.5"], memory: ["2.5"] },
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
    {
      name: "keeps optional answers as typed",
      questions: decision.map((entry) => ({ ...entry, allowEmpty: true })),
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
    const labels = text.split("\n").flatMap((line) => line.match(/^([^:"]+ \d+): /)?.[1] ?? []);

    expect(labels).toHaveLength(2);
    expect(text).toContain(`Start each line with its label, such as "${labels[0]}:".`);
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
])("keeps numbered headings for $name", ({ flags }) => {
  const questions = decision.map((entry) => Object.assign({}, entry, flags));

  expect(promptText(questions)).toContain("1. Ruling\nRuling?\n1. Deny");
  expect(promptText(questions)).toContain("Reply by number or question id.");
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

it("keeps positional text for direct SDK callers", () => {
  expect(formatAgentHarnessUserInputPrompt(decision)).toContain("1. Ruling\n");
  expect(buildAgentHarnessUserInputAnswers(decision, "2. Allow\n1. Approved").answers).toEqual({
    ruling: { answers: ["2. Allow"] },
    authorization: { answers: ["1. Approved"] },
  });
});
