// @vitest-environment node
import { expect, it } from "vitest";
import { message, toolResult } from "./chat-thread-fixtures.test-support.ts";
import { groupMessages } from "./chat-thread-grouping.ts";
import { collapseCompletedTurnWork } from "./chat-turn-presentation.ts";

const sessionKey = "agent:main:dashboard:answers";
const provider = { provider: "clawrouter", model: "anthropic/claude-opus-5-5" };

function groupHistory(messages: unknown[], showReasoning = false) {
  return groupMessages(
    messages.map((entry, index) => ({ kind: "message", key: `message:${index}`, message: entry })),
    {},
    undefined,
    showReasoning,
  );
}

function tool(id: string, timestamp: number, extra: object = {}) {
  return toolResult(id, "read", "Evidence", timestamp, extra);
}

function collapse(messages: unknown[]) {
  return collapseCompletedTurnWork(groupHistory(messages, true), { sessionKey, runWorking: false });
}

it("keeps a failed attempt's work beside its partial reply before a later completed answer", () => {
  const messages = [
    message("user", "Check the notes.", 1),
    message("assistant", [{ type: "thinking", thinking: "Reading the notes." }], 2, {
      ...provider,
      runId: "failed-run",
      stopReason: "toolUse",
    }),
    message("assistant", [{ type: "toolCall", id: "read-notes", name: "read", arguments: {} }], 3, {
      ...provider,
      runId: "failed-run",
      stopReason: "toolUse",
    }),
    tool("read-notes", 4, { runId: "failed-run" }),
    message("assistant", [{ type: "text", text: "I started reading the notes." }], 5, {
      ...provider,
      runId: "failed-run",
      stopReason: "aborted",
      openclawAbort: { aborted: true },
    }),
    message(
      "assistant",
      [
        { type: "thinking", thinking: "Trying again." },
        { type: "toolCall", id: "read-again", name: "read", arguments: {} },
      ],
      6,
      { ...provider, runId: "success-run", stopReason: "toolUse" },
    ),
    tool("read-again", 7, { runId: "success-run" }),
    message("assistant", [{ type: "text", text: "The notes are checked." }], 8, {
      ...provider,
      runId: "success-run",
      phase: "final_answer",
      stopReason: "stop",
    }),
  ];

  const items = collapse(messages);
  const workGroup = items.find((item) => item.kind === "work-group");
  expect(workGroup).toBeDefined();
  const folded = JSON.stringify(workGroup);
  expect(folded).toContain("Trying again.");
  expect(folded).toContain("read-again");
  expect(folded).not.toContain("Reading the notes.");
  expect(folded).not.toContain("read-notes");
  expect(folded).not.toContain("I started reading the notes.");

  const visible = JSON.stringify(items.filter((item) => item.kind === "group"));
  expect(visible).toContain("Reading the notes.");
  expect(visible).toContain("I started reading the notes.");
  expect(visible).toContain("The notes are checked.");
  expect(visible.indexOf("Reading the notes.")).toBeLessThan(
    visible.indexOf("I started reading the notes."),
  );
});

it("keeps untagged failed CLI activity beside its interrupted partial before a later continuation", () => {
  const nonOpenAI = { provider: "openrouter", model: "qwen/qwen4-35b-a3b" };
  const messages = [
    message("user", "Check the notes.", 1),
    tool("read-notes", 2),
    message("assistant", [{ type: "text", text: "I started reading the notes." }], 3, {
      ...nonOpenAI,
      runId: "failed-run",
      stopReason: "aborted",
      openclawAbort: { aborted: true },
    }),
    message(
      "assistant",
      [
        { type: "thinking", thinking: "Trying again." },
        { type: "toolCall", id: "read-again", name: "read", arguments: {} },
      ],
      4,
      { ...nonOpenAI, runId: "success-run", stopReason: "toolUse" },
    ),
    tool("read-again", 5, { runId: "success-run" }),
    message("assistant", [{ type: "text", text: "The notes are checked." }], 6, {
      ...nonOpenAI,
      runId: "success-run",
      phase: "final_answer",
      stopReason: "stop",
    }),
  ];

  const items = collapse(messages);
  const workGroups = items.filter((item) => item.kind === "work-group");
  expect(workGroups).toHaveLength(1);
  const folded = JSON.stringify(workGroups[0]);
  expect(folded).toContain("Trying again.");
  expect(folded).toContain("read-again");
  expect(folded).not.toContain("read-notes");
  expect(folded).not.toContain("I started reading the notes.");

  const visible = JSON.stringify(items.filter((item) => item.kind === "group"));
  expect(visible).toContain("read-notes");
  expect(visible).toContain("I started reading the notes.");
  expect(visible).toContain("The notes are checked.");
  expect(visible.indexOf("read-notes")).toBeLessThan(
    visible.indexOf("I started reading the notes."),
  );
});

it("keeps an untagged stopped reply's own reasoning beside its partial text", () => {
  const nonOpenAI = { provider: "openrouter", model: "qwen/qwen4-35b-a3b" };
  const messages = [
    message("user", "Check the notes.", 1),
    message(
      "assistant",
      [
        { type: "thinking", thinking: "Reading the notes." },
        { type: "text", text: "I started reading the notes." },
      ],
      2,
      { ...nonOpenAI, stopReason: "aborted", openclawAbort: { aborted: true } },
    ),
    message(
      "assistant",
      [
        { type: "thinking", thinking: "Trying again." },
        { type: "toolCall", id: "read-again", name: "read", arguments: {} },
      ],
      3,
      { ...nonOpenAI, runId: "success-run", stopReason: "toolUse" },
    ),
    tool("read-again", 4, { runId: "success-run" }),
    message("assistant", [{ type: "text", text: "The notes are checked." }], 5, {
      ...nonOpenAI,
      runId: "success-run",
      phase: "final_answer",
      stopReason: "stop",
    }),
  ];

  const items = collapse(messages);
  const workGroups = items.filter((item) => item.kind === "work-group");
  expect(workGroups).toHaveLength(1);
  const folded = JSON.stringify(workGroups[0]);
  expect(folded).toContain("Trying again.");
  expect(folded).toContain("read-again");
  expect(folded).not.toContain("Reading the notes.");
  expect(folded).not.toContain("I started reading the notes.");

  const visible = JSON.stringify(items.filter((item) => item.kind === "group"));
  expect(visible).toContain("Reading the notes.");
  expect(visible).toContain("I started reading the notes.");
  expect(visible.indexOf("Reading the notes.")).toBeLessThan(
    visible.indexOf("I started reading the notes."),
  );
});

it("does not open a Worked disclosure for an answer whose only thinking is blank", () => {
  const messages = [
    message("user", "Check the layout.", 1),
    message(
      "assistant",
      [
        { type: "thinking", thinking: "" },
        { type: "text", text: "The layout is fine." },
      ],
      2,
      { ...provider, stopReason: "stop" },
    ),
  ];
  const groups = groupHistory(messages, true);
  const collapsed = collapseCompletedTurnWork(groups, { sessionKey, runWorking: false });
  expect(collapsed).toEqual(groups);
  expect(JSON.stringify(collapsed)).not.toContain("work-group");
});
