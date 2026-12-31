// @vitest-environment node
import { expect, it } from "vitest";
import type { ChatDisplayFacts } from "../../lib/chat/row-display-facts.ts";
import { resolveFullMessageRecovery } from "./chat-message-recovery.ts";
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

function collapse(messages: unknown[], recoveredMessage?: (message: unknown) => unknown) {
  return collapseCompletedTurnWork(groupHistory(messages, true), {
    sessionKey,
    runWorking: false,
    recoveredMessage,
  });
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

const savedThinking = { type: "thinking", thinking: "Saved reasoning." };
const savedAnswer = { type: "text", text: "Saved answer." };
const fullThinking = { type: "thinking", thinking: "Full reasoning." };
const fullAnswer = { type: "text", text: "Full answer." };
const media = [{ path: "/workspace/proof.txt", fileName: "proof.txt" }];

function cappedReply(extra: object) {
  return message("assistant", [savedThinking, savedAnswer], 2, {
    ...provider,
    runId: "capped-run",
    __openclaw: { id: "capped-reply", truncated: true, media },
    ...extra,
  });
}

function recoveredRows(reply: unknown, content: unknown, outcome: object = {}) {
  const full = {
    role: "assistant",
    content,
    ...outcome,
    __openclaw: { id: "capped-reply", media },
  };
  const expansion = () => ({
    status: "loaded" as const,
    markdown: "Full answer.",
    revision: 2,
    message: full,
  });
  const items = collapse([message("user", "Recover it.", 1), reply], (row) => {
    const state = resolveFullMessageRecovery(row, "assistant", {
      canFetchFullMessage: true,
      getAssistantMessageExpansion: expansion,
    })?.state;
    return state?.status === "loaded" ? state.message : undefined;
  });
  const rows = items.flatMap((item) => {
    const groups = item.kind === "work-group" ? item.groups : item.kind === "group" ? [item] : [];
    return groups
      .filter((group) => group.role === "assistant")
      .flatMap((group) =>
        group.messages.map((entry) => ({
          worked: item.kind === "work-group",
          message: entry.message,
        })),
      );
  });
  return rows.map((row) => {
    const recovery = resolveFullMessageRecovery(row.message, "assistant", {
      canFetchFullMessage: true,
      getAssistantMessageExpansion: expansion,
    });
    const state = recovery?.state;
    const shown = state?.status === "loaded" ? state.message : row.message;
    return { worked: row.worked, shown: JSON.stringify(shown) };
  });
}

it("partitions a recovered reply between Worked and the answer", () => {
  const rows = recoveredRows(cappedReply({ stopReason: "stop" }), [fullThinking, fullAnswer]);

  expect(rows.map((row) => row.worked)).toEqual([true, false]);
  expect(rows[0]?.shown).toContain("Full reasoning.");
  expect(rows[0]?.shown).not.toContain("Full answer.");
  expect(rows[0]?.shown).not.toContain("proof.txt");
  expect(rows[1]?.shown).toContain("Full answer.");
  expect(rows[1]?.shown).toContain("proof.txt");
  expect(rows[1]?.shown).not.toContain("reasoning.");
});

it("keeps the saved reasoning when the recovered record has none", () => {
  const rows = recoveredRows(cappedReply({ stopReason: "stop" }), "Full answer.");

  expect(rows[0]?.shown).toContain("Saved reasoning.");
  expect(rows[1]?.shown).toContain("Full answer.");
});

const omitted = [{ type: "text", text: "[chat.history omitted: message too large]" }];

it("folds thinking first revealed by full-message recovery", () => {
  const reply = cappedReply({ content: omitted, stopReason: undefined });
  const rows = recoveredRows(reply, [fullThinking, fullAnswer], { stopReason: "stop" });

  expect(rows.map((row) => row.worked)).toEqual([true, false]);
  expect(rows[0]?.shown).toContain("Full reasoning.");
  expect(rows[0]?.shown).not.toContain("Full answer.");
  expect(rows[1]?.shown).toContain("Full answer.");
  expect(rows[1]?.shown).not.toContain("Full reasoning.");
});

it.each([
  ["stopped", { stopReason: "aborted", openclawAbort: { aborted: true } }],
  ["failed", { stopReason: "error", errorMessage: "Provider failed." }],
])("keeps a %s reply first revealed by recovery inline", (_outcome, extra) => {
  const reply = cappedReply({ content: omitted });
  const rows = recoveredRows(reply, [fullThinking, fullAnswer], extra);

  expect(rows.map((row) => row.worked)).toEqual([false]);
});

it.each([
  ["stopped", { stopReason: "aborted", openclawAbort: { aborted: true } }],
  ["failed", { stopReason: "error", errorMessage: "Provider failed." }],
])("keeps a %s recovered reply whole and inline", (_outcome, extra) => {
  const rows = recoveredRows(cappedReply(extra), [fullThinking, fullAnswer]);

  expect(rows).toHaveLength(1);
  expect(rows[0]?.worked).toBe(false);
  expect(rows[0]?.shown).toContain("Full reasoning.");
  expect(rows[0]?.shown).toContain("Full answer.");
});

const readThenCapped = (extra: object = {}) => [
  message("user", "Read the notes.", 1),
  message("assistant", [{ type: "toolCall", id: "read-notes", name: "read", arguments: {} }], 2, {
    ...provider,
    runId: "capped-run",
    stopReason: "toolUse",
  }),
  tool("read-notes", 3, { runId: "capped-run" }),
  cappedReply({
    content: omitted,
    __openclaw: { id: "capped-reply", truncated: true, reason: "oversized" },
    ...extra,
  }),
];

it.each([
  ["has not been recovered", undefined],
  ["is recovered as stopped", { stopReason: "aborted", openclawAbort: { aborted: true } }],
  ["is recovered as failed", { stopReason: "error", errorMessage: "Provider failed." }],
])("keeps work inline while an oversized reply %s", (_state, outcome) => {
  const items = collapse(readThenCapped(), () =>
    outcome ? { role: "assistant", content: [fullAnswer], ...outcome } : undefined,
  );

  expect(items.some((item) => item.kind === "work-group")).toBe(false);
});

it("folds the work once an oversized reply is recovered as completed", () => {
  const items = collapse(readThenCapped(), () => ({
    role: "assistant",
    content: [fullAnswer],
    stopReason: "stop",
  }));

  expect(JSON.stringify(items.find((item) => item.kind === "work-group"))).toContain("read-notes");
});

const completedRead = [
  message("assistant", [{ type: "toolCall", id: "read-notes", name: "read", arguments: {} }], 2, {
    ...provider,
    runId: "done-run",
    stopReason: "toolUse",
  }),
  tool("read-notes", 3, { runId: "done-run" }),
  message("assistant", [{ type: "text", text: "First answer." }], 4, {
    ...provider,
    runId: "done-run",
    stopReason: "stop",
  }),
];
const oversized = { __openclaw: { id: "oversized-row", truncated: true, reason: "oversized" } };

it.each([
  ["prompt", [message("user", omitted, 1, oversized), ...completedRead]],
  [
    "tool result",
    [
      message("user", "Read the notes.", 1),
      completedRead[0],
      tool("read-notes", 3, { runId: "done-run", ...oversized }),
      completedRead[2],
    ],
  ],
])("folds completed work in a turn with an oversized %s", (_row, messages) => {
  expect(collapse(messages).some((item) => item.kind === "work-group")).toBe(true);
});

it.each([
  ["has not been recovered", undefined],
  ["is recovered as failed", { role: "assistant", content: [fullAnswer], stopReason: "error" }],
])("keeps an earlier completed fold while a capped follow-up %s", (_state, recovered) => {
  const items = collapse(
    [
      message("user", "Read the notes.", 1),
      ...completedRead,
      message("assistant", omitted, 5, { ...provider, runId: "follow-up-run", ...oversized }),
    ],
    () => recovered,
  );

  expect(JSON.stringify(items.find((item) => item.kind === "work-group"))).toContain("read-notes");
});

it.each([
  ["has not been recovered", undefined],
  ["is recovered as failed", { role: "assistant", content: [fullAnswer], stopReason: "error" }],
])("keeps the earlier fold while a capped follow-up in the same run %s", (_state, recovered) => {
  const items = collapse(
    [
      message("user", "Read the notes.", 1),
      ...completedRead,
      message("assistant", omitted, 5, { ...provider, runId: "done-run", ...oversized }),
    ],
    () => recovered,
  );
  const folded = JSON.stringify(items.find((item) => item.kind === "work-group"));

  expect(folded).toContain("read-notes");
  expect(folded).not.toContain("oversized-row");
});

it("keeps the fold when the first of two adjacent capped replies recovers as the answer", () => {
  const capped = (id: string, timestamp: number) =>
    message("assistant", omitted, timestamp, {
      ...provider,
      runId: "done-run",
      __openclaw: { id, truncated: true, reason: "oversized" },
    });
  const items = collapse(
    [
      message("user", "Read the notes.", 1),
      ...completedRead.slice(0, 2),
      capped("first-capped", 4),
      capped("second-capped", 5),
    ],
    (row) =>
      JSON.stringify(row).includes('"first-capped"')
        ? { role: "assistant", content: [fullAnswer], stopReason: "stop" }
        : undefined,
  );

  expect(JSON.stringify(items.find((item) => item.kind === "work-group"))).toContain("read-notes");
});

it.each([
  ["a tool step", { stopReason: "toolUse" }],
  ["commentary", { phase: "commentary" }],
])("keeps work inline when the capped last row recovers as %s", (_state, extra) => {
  const items = collapse(readThenCapped(), () => ({
    role: "assistant",
    content: [fullAnswer],
    ...extra,
  }));

  expect(items.some((item) => item.kind === "work-group")).toBe(false);
});

it("folds a resumed oversized answer once it is recovered as completed", () => {
  const items = groupHistory(readThenCapped(), true);
  items.splice(-1, 0, {
    kind: "notice",
    key: "handoff",
    label: "Waited",
    timestamp: 3,
    handoffBoundary: true,
  } as (typeof items)[number]);
  const collapsed = collapseCompletedTurnWork(items, {
    sessionKey,
    runWorking: false,
    recoveredMessage: () => ({ role: "assistant", content: [fullAnswer], stopReason: "stop" }),
  });

  expect(JSON.stringify(collapsed.find((item) => item.kind === "work-group"))).toContain(
    "read-notes",
  );
});

it("partitions a retained full reply after the live expansion is gone", () => {
  const items = collapse([message("user", "Recover it.", 1), cappedReply({ stopReason: "stop" })]);
  const rows = items.flatMap((item) =>
    item.kind === "work-group"
      ? item.groups.flatMap((group) => group.messages)
      : item.kind === "group" && item.role === "assistant"
        ? item.messages
        : [],
  );
  const displayFacts: ChatDisplayFacts = {
    forRow: () => ({
      read: () => ({
        scope: "recovery",
        facts: {
          recoveredMessage: {
            source: "Saved answer.",
            message: { role: "assistant", content: [fullThinking, fullAnswer] },
          },
        },
      }),
      write: () => {},
    }),
  };
  const shown = rows.map((row) => {
    const state = resolveFullMessageRecovery(row.message, "assistant", {
      displayFacts,
    })?.state;
    return JSON.stringify(state?.status === "loaded" ? state.message : null);
  });

  expect(shown[0]).toContain("Full reasoning.");
  expect(shown[0]).not.toContain("Full answer.");
  expect(shown[1]).toContain("Full answer.");
  expect(shown[1]).not.toContain("Full reasoning.");
});

it("keeps work inline when an oversized reply recovers as thinking alone", () => {
  const items = collapse(readThenCapped(), () => ({
    role: "assistant",
    content: [fullThinking],
    stopReason: "stop",
  }));

  expect(items.some((item) => item.kind === "work-group")).toBe(false);
});

it("keeps trailing work inline when a same-run capped follow-up recovers as thinking alone", () => {
  const messages = [
    message("user", "Read the notes.", 1),
    message("assistant", [{ type: "toolCall", id: "read-first", name: "read", arguments: {} }], 2, {
      ...provider,
      runId: "same-run",
      stopReason: "toolUse",
    }),
    tool("read-first", 3, { runId: "same-run" }),
    message("assistant", [{ type: "text", text: "First answer." }], 4, {
      ...provider,
      runId: "same-run",
      phase: "final_answer",
      stopReason: "stop",
    }),
    message(
      "assistant",
      [{ type: "toolCall", id: "read-second", name: "read", arguments: {} }],
      5,
      { ...provider, runId: "same-run", stopReason: "toolUse" },
    ),
    tool("read-second", 6, { runId: "same-run" }),
    message("assistant", omitted, 7, {
      ...provider,
      runId: "same-run",
      __openclaw: { id: "thinking-only-reply", truncated: true, reason: "oversized", media },
    }),
  ];

  const items = collapse(messages, () => ({
    role: "assistant",
    content: [fullThinking],
    stopReason: "stop",
  }));
  const workGroups = items.filter((item) => item.kind === "work-group");
  expect(workGroups).toHaveLength(1);
  const folded = JSON.stringify(workGroups[0]);
  expect(folded).toContain("read-first");
  expect(folded).not.toContain("read-second");

  const visible = JSON.stringify(items.filter((item) => item.kind !== "work-group"));
  expect(visible).toContain("First answer.");
  expect(visible).toContain("read-second");
  expect(visible).toContain("thinking-only-reply");
});

it("treats a recovered media-only reply with a text placeholder as a reply boundary", () => {
  const messages = [
    message("user", "Render the proof.", 1),
    message("assistant", [{ type: "text", text: "Failed attempt." }], 2, {
      ...provider,
      runId: "media-run",
      stopReason: "error",
    }),
    message("assistant", omitted, 3, {
      ...provider,
      runId: "media-run",
      __openclaw: { id: "media-answer", truncated: true, reason: "oversized" },
    }),
    message("assistant", [{ type: "toolCall", id: "read-tail", name: "read", arguments: {} }], 4, {
      ...provider,
      runId: "media-run",
      stopReason: "toolUse",
    }),
    tool("read-tail", 5, { runId: "media-run" }),
  ];

  const items = collapse(messages, (row) =>
    JSON.stringify(row).includes('"media-answer"')
      ? {
          role: "assistant",
          content: [{ type: "image", source: { type: "base64", data: "image-data" } }],
          __openclaw: { id: "media-answer", media },
          stopReason: "stop",
        }
      : undefined,
  );
  const workGroups = items.filter((item) => item.kind === "work-group");
  expect(workGroups).toHaveLength(1);
  const folded = JSON.stringify(workGroups[0]);
  expect(folded).toContain("read-tail");
  expect(
    JSON.stringify(
      workGroups[0].groups.map((group) => group.messages.map((entry) => entry.message)),
    ),
  ).not.toContain("media-answer");

  const visible = JSON.stringify(items.filter((item) => item.kind !== "work-group"));
  expect(visible).toContain("Failed attempt.");
  expect(visible).toContain("media-answer");
});
