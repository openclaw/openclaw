import { describe, expect, it } from "vitest";
import {
  buildAgentHarnessUserInputAnswers,
  buildAgentHarnessQuestionPromptPayload,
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

const yesNo = [
  question("first", "First", ["Yes", "No"]),
  question("second", "Second", ["Yes", "No"]),
];

const described = [
  {
    ...question("deploy", "Deploy"),
    options: [{ label: "Staging", description: "Safe" }, { label: "Production" }],
  },
  {
    ...question("checks", "Checks"),
    options: [
      { label: "Unit", description: "Focused" },
      { label: "Lint", description: "Quick" },
    ],
  },
];

const multi = (id: string, header: string, labels: string[]) => ({
  ...question(id, header, labels),
  multiSelect: true,
});

const promptText = (questions: AgentHarnessUserInputQuestion[]) =>
  buildAgentHarnessQuestionPromptPayload({ questionId: "ask_1", questions }).text;

describe.each([
  { reader: "harness questions", isAskUser: false },
  { reader: "ask_user", isAskUser: true },
])("numbered replies to $reader", ({ isAskUser }) => {
  const buildAnswers = (questions: AgentHarnessUserInputQuestion[], reply: string) =>
    buildPendingQuestionAnswers(questions, reply, isAskUser);

  it.each([
    {
      name: "binds numbered reply lines to their questions",
      questions: decision,
      reply: "1. Deny\n2. Approved",
      expected: { ruling: ["Deny"], authorization: ["Approved"] },
    },
    {
      name: "does not reuse a numbered line as another question's answer",
      questions: decision,
      reply: "2. Approved",
      expected: { ruling: [], authorization: ["Approved"] },
    },
    {
      name: "does not use a repeated numbered line as another question's answer",
      questions: decision,
      reply: "2. Approved\n2. Approved",
      expected: { ruling: [], authorization: [] },
    },
    {
      name: "binds replies that copy the prompt's question labels",
      questions: decision,
      reply: "Question 2: Approved\nQuestion 1: Deny",
      expected: { ruling: ["Deny"], authorization: ["Approved"] },
    },
    {
      name: "gives a label to the header it equals",
      questions: [question("plan", "Question 2"), question("checks", "Checks")],
      reply: "Question 2: Run them",
      expected: { plan: ["Run them"], checks: [] },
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
      name: "keys dotted headers at the colon",
      questions: [question("runtime", "Node.js"), question("region", "U.S. region")],
      reply: "U.S. region: East\nNode.js: 22",
      expected: { runtime: ["22"], region: ["East"] },
    },
    {
      name: "reads reversed question numbers",
      questions: decision,
      reply: "2. Approved\n1. Deny",
      expected: { ruling: ["Deny"], authorization: ["Approved"] },
    },
    {
      name: "asks again when copied options also fit by number",
      questions: decision,
      reply: "2. Allow\n1. Approved",
      expected: { ruling: [], authorization: [] },
    },
    {
      name: "asks again for copied fixed options",
      questions: decision.map((entry) => ({ ...entry, isOther: false })),
      reply: "2. Allow\n1. Approved",
      expected: { ruling: [], authorization: [] },
    },
    {
      name: "keeps copied descriptions as typed",
      questions: described,
      reply: "1. Staging - Safe\n2. Lint - Quick",
      expected: { deploy: ["Staging - Safe"], checks: ["Lint - Quick"] },
    },
    {
      name: "asks again for copied descriptions out of order",
      questions: described,
      reply: "2. Production\n1. Unit - Focused",
      expected: { deploy: [], checks: [] },
    },
    {
      name: "does not pick between options shown with the same text",
      questions: [
        {
          ...question("region", "Region"),
          options: [
            { label: "US", description: "East - blue" },
            { label: "US - East", description: "blue" },
          ],
        },
        question("checks", "Checks", ["Unit", "E2E"]),
      ],
      reply: "Question 1: US - East - blue\nQuestion 2: E2E",
      expected: { region: ["US - East - blue"], checks: ["E2E"] },
    },
    {
      name: "does not answer a question whose number is missing",
      questions: [
        question("deploy", "Deploy", ["Staging", "Production"]),
        question("checks", "Checks", ["Skip", "Lint"]),
      ],
      reply: "1. Staging\n1. Skip",
      expected: { deploy: [], checks: [] },
    },
    {
      name: "reads equal options in order",
      questions: yesNo,
      reply: "1. Yes\n2. No",
      expected: { first: ["Yes"], second: ["No"] },
    },
    {
      name: "reads swapped equal options by number",
      questions: yesNo,
      reply: "2. Yes\n1. No",
      expected: { first: ["No"], second: ["Yes"] },
    },
    {
      name: "asks again for matching equal options",
      questions: yesNo,
      reply: "2. No\n1. Yes",
      expected: { first: [], second: [] },
    },
    {
      name: "accepts two readings with equal answers",
      questions: [
        question("first", "First", ["Yes", "No"]),
        question("second", "Second", ["No", "Yes"]),
      ],
      reply: "2. No\n1. No",
      expected: { first: ["No"], second: ["No"] },
    },
    {
      name: "asks again when a label names no question",
      questions: decision,
      reply: "Question 2: Approved\nQuestion 3: Deny",
      expected: { ruling: [], authorization: [] },
    },
    {
      name: "asks again when an extra number names no question",
      questions: decision,
      reply: "1. Deny\n2. Approved\n3. Canary",
      expected: { ruling: [], authorization: [] },
    },
    {
      name: "asks again for a number without an answer",
      questions: decision,
      reply: "1.\n2. Approved",
      expected: { ruling: [], authorization: ["Approved"] },
    },
    {
      name: "asks again for copied options with a numeric label",
      questions: [
        question("color", "Color", ["Blue", "1"]),
        question("light", "Light", ["Green", "Red"]),
      ],
      reply: "2. 1\n1. Green",
      expected: { color: [], light: [] },
    },
    {
      name: "asks again when one line is another question's option",
      questions: decision,
      reply: "2. Allow\n1. Not yet",
      expected: { ruling: [], authorization: [] },
    },
    {
      name: "asks again for a question numbered twice",
      questions: yesNo,
      reply: "1. No\n1. Yes\n2. No",
      expected: { first: [], second: ["No"] },
    },
    {
      name: "asks again when both readings fit",
      questions: [
        question("deploy", "Deploy", ["Staging", "Unit, E2E"]),
        multi("checks", "Checks", ["Staging", "Unit", "E2E"]),
      ],
      reply: "2. Unit, E2E\n1. Staging",
      expected: { deploy: [], checks: [] },
    },
    {
      name: "keeps options that look like labels",
      questions: [
        question("mode", "Mode", ["Question 1: Draft", "Draft"]),
        question("status", "Status", ["Question 2: Final", "Final"]),
      ],
      reply: "Question 1: Draft\nQuestion 2: Final",
      expected: { mode: ["Question 1: Draft"], status: ["Question 2: Final"] },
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
        {
          ...question("status", "Status"),
          options: [
            { label: "Final status", value: "Question 2: Final" },
            { label: "Plain final", value: "Final" },
          ],
        },
      ],
      reply: "Question 1: Draft\nQuestion 2: Final",
      expected: { mode: ["Question 1: Draft"], status: ["Question 2: Final"] },
    },
    {
      name: "keeps headers that look like labels",
      questions: [
        question("first", "Question 2", ["Yes", "No"]),
        question("second", "Question 1", ["Yes", "No"]),
      ],
      reply: "Question 1: Yes\nQuestion 2: No",
      expected: { first: ["No"], second: ["Yes"] },
    },
    {
      name: "leaves one header like a label alone",
      questions: [
        question("plan", "Question 2", ["Yes", "No"]),
        question("checks", "Checks", ["Yes", "No"]),
      ],
      reply: "Question 2: Yes\nQuestion 1: No",
      expected: { plan: ["Yes"], checks: ["Question 1: No"] },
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
    {
      name: "leaves mixed dotted and named lines alone",
      questions: decision,
      reply: "2. Approved\nruling: Deny",
      expected: { ruling: ["Deny"], authorization: ["ruling: Deny"] },
    },
    {
      name: "leaves mixed colon and named lines alone",
      questions: decision,
      reply: "2: Approved\nAuthorization: Deferred",
      expected: { ruling: ["2: Approved"], authorization: ["Deferred"] },
    },
    {
      name: "keeps colon numbers ahead of position",
      questions: [
        question("deploy", "Deploy", ["Staging", "Production"]),
        question("checks", "Checks", ["Unit", "E2E"]),
      ],
      reply: "Staging\n1: Production\n2: E2E",
      expected: { deploy: ["Production"], checks: ["E2E"] },
    },
    {
      name: "keeps headers that all start with numbers",
      questions: [question("region", "1. Region"), question("mode", "2. Mode")],
      reply: "1. Region: East\n2. Mode: Fast",
      expected: { region: ["East"], mode: ["Fast"] },
    },
    {
      name: "keeps a header starting with a number",
      questions: [question("region", "1. Region"), question("mode", "Mode")],
      reply: "1. Region: East\nMode: Fast",
      expected: { region: ["East"], mode: ["Fast"] },
    },
    {
      name: "keeps an option starting with a number",
      questions: [
        question("data", "Data", ["1. Keep", "2. Drop"]),
        question("logs", "Logs", ["1. Drop", "2. Keep"]),
      ],
      reply: "2. Drop\n1. Drop",
      expected: { data: ["2. Drop"], logs: ["1. Drop"] },
    },
    {
      name: "reads question labels before numbered options",
      questions: [
        question("data", "Data", ["1. Keep", "2. Drop"]),
        question("logs", "Logs", ["1. Drop", "2. Keep"]),
      ],
      reply: "Question 2: 1. Drop\nQuestion 1: 2. Drop",
      expected: { data: ["2. Drop"], logs: ["1. Drop"] },
    },
    {
      name: "keeps several numbered options",
      questions: [
        multi("checks", "Checks", ["1. Unit", "2. Lint"]),
        question("when", "When", ["Now", "Later"]),
      ],
      reply: "1. Unit, 2. Lint\nLater",
      expected: { checks: ["1. Unit", "2. Lint"], when: ["Later"] },
    },
    {
      name: "keeps text that looks like a number key",
      questions: [question("length", "Length"), question("size", "Size")],
      reply: "2-day\nsize: large",
      expected: { length: ["2-day"], size: ["large"] },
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
      name: "keeps skipped lines",
      questions: decision,
      reply: "\n Approved ",
      expected: { ruling: [], authorization: ["Approved"] },
    },
  ])("$name", ({ questions, reply, expected }) => {
    expect(buildAnswers(questions, reply).answers).toEqual(
      Object.fromEntries(Object.entries(expected).map(([id, answers]) => [id, { answers }])),
    );
  });

  it.each([
    ["Question 2", "Checks"],
    ["Question 2", "Question 1"],
    ["Question 2", "Numbered question 1"],
  ])("binds shown labels with headers %s and %s", (first, second) => {
    const questions = [
      question("first", first, ["Yes", "No"]),
      question("second", second, ["Yes", "No"]),
    ];
    const labels = promptText(questions)
      .split("\n")
      .flatMap((line) => line.match(/^([^:]+ \d+): /)?.[1] ?? []);

    expect(labels).toHaveLength(2);
    expect(buildAnswers(questions, `${labels.toReversed().join(": Yes\n")}: No`).answers).toEqual({
      first: { answers: ["No"] },
      second: { answers: ["Yes"] },
    });
    expect(buildAnswers(questions, `${first}: Yes\n${second}: No`).answers).toEqual({
      first: { answers: ["Yes"] },
      second: { answers: ["No"] },
    });
  });
});

it.each([
  { name: "forms", flags: { presentation: "form" as const } },
  { name: "optional questions", flags: { allowEmpty: true } },
])("keeps numbered headings for $name", ({ flags }) => {
  const questions = [
    { ...question("ruling", "Ruling", ["Deny"]), question: "After:\n1. Review", ...flags },
    { ...question("note", "Note"), ...flags },
  ];

  expect(promptText(questions)).toContain(
    [
      "Agent needs input:",
      "",
      "1. Ruling",
      "After:",
      "1. Review",
      "1. Deny",
      "Other: reply with your own answer.",
      "",
      "2. Note",
      "Note?",
      "Other: reply with your own answer.",
    ].join("\n"),
  );
});

it("reads option names without (Recommended) after ask_user question numbers", () => {
  const questions = [
    question("deploy", "Deploy", ["Staging (Recommended)", "Production"]),
    multi("checks", "Checks", ["Unit (Recommended)", "E2E", "Lint"]),
  ];

  expect(buildPendingQuestionAnswers(questions, "2. unit, Lint\n1. Staging", true).answers).toEqual(
    {
      deploy: { answers: ["Staging (Recommended)"] },
      checks: { answers: ["Unit (Recommended)", "Lint"] },
    },
  );
});

it("keeps positional text for direct SDK callers", () => {
  expect(formatAgentHarnessUserInputPrompt(decision)).toContain("1. Ruling\n");
  expect(buildAgentHarnessUserInputAnswers(decision, "2. Allow\n1. Approved").answers).toEqual({
    ruling: { answers: ["2. Allow"] },
    authorization: { answers: ["1. Approved"] },
  });
});
