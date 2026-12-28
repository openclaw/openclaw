import { describe, expect, it } from "vitest";
import { buildAgentHarnessUserInputAnswers, buildAskUserAnswers } from "./user-input-bridge.js";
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

const multi = (id: string, header: string, labels: string[]) => ({
  ...question(id, header, labels),
  multiSelect: true,
});

describe.each([
  { reader: "shared questions", buildAnswers: buildAgentHarnessUserInputAnswers },
  { reader: "ask_user", buildAnswers: buildAskUserAnswers },
])("numbered replies to $reader", ({ buildAnswers }) => {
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
      expected: { ruling: [], authorization: ["Approved"] },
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
      name: "keeps copied options on their questions",
      questions: decision,
      reply: "2. Allow\n1. Approved",
      expected: { ruling: ["Allow"], authorization: ["Approved"] },
    },
    {
      name: "reads a copied option description",
      questions: [
        {
          ...question("deploy", "Deploy"),
          options: [{ label: "Staging" }, { label: "Production", description: "Ship to users" }],
        },
        question("checks", "Checks", ["Unit", "Lint"]),
      ],
      reply: "2. Production - Ship to users\n1. Unit",
      expected: { deploy: ["Production"], checks: ["Unit"] },
    },
    {
      name: "reads copied recommended options",
      questions: [
        question("deploy", "Deploy", ["Staging (Recommended)", "Production"]),
        question("checks", "Checks", ["Unit (Recommended)", "Lint"]),
      ],
      reply: "1. Staging (Recommended)\n1. Unit (Recommended)",
      expected: { deploy: ["Staging (Recommended)"], checks: ["Unit (Recommended)"] },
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
      name: "uses the last line for a number",
      questions: yesNo,
      reply: "1. No\n1. Yes\n2. No",
      expected: { first: ["Yes"], second: ["No"] },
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
});

it("reads option names without (Recommended) after ask_user question numbers", () => {
  const questions = [
    question("deploy", "Deploy", ["Staging (Recommended)", "Production"]),
    multi("checks", "Checks", ["Unit (Recommended)", "E2E", "Lint"]),
  ];

  expect(buildAskUserAnswers(questions, "2. unit, Lint\n1. Staging").answers).toEqual({
    deploy: { answers: ["Staging (Recommended)"] },
    checks: { answers: ["Unit (Recommended)", "Lint"] },
  });
});
