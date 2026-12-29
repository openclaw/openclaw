// @vitest-environment node
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it } from "vitest";
import { projectChatDisplayMessagesWithState } from "../../../../src/gateway/chat-display-projection.ts";
import { MemoryCliSessionHistoryIndex } from "../../../../src/gateway/cli-session-history-index-memory.ts";
import { mergeImportedChatHistoryMessages } from "../../../../src/gateway/cli-session-history.test-support.ts";
import {
  joinedSessionMessageTurn,
  sessionMessageDuringTool,
  sessionMessageTurns,
  sessionMessagesAroundTool,
} from "../../test-helpers/session-message-turns.ts";
import { buildChatItems } from "./chat-thread-build.ts";
import { displayChatHistory } from "./chat-thread-facts.ts";
import { createProps } from "./chat-thread.test-support.ts";

const idOf = (row: unknown) => asOptionalRecord(asOptionalRecord(row)?.["__openclaw"])?.id;

/** Returns the messages that the chat shows a "no response" line under. */
function notedMessageIds(props: Parameters<typeof createProps>[0]) {
  const items = buildChatItems(createProps(props));
  return items.flatMap((item, index) => {
    const previous = items[index - 1];
    return item.key.startsWith("notice:no-response:") && previous?.kind === "group"
      ? [idOf(previous.messages[0]?.message)]
      : [];
  });
}

it.each(["silent", "delivered", "error"] as const)(
  "shows only activity outside a settled silent turn with a %s neighbor",
  (neighbor) => {
    const ts = 1700000000000;
    const native = (id: string, turn: string) => ({
      id,
      externalId: id,
      cliSessionId: "synthetic-cli",
      importedFrom: "claude-cli",
      turnExternalId: turn,
    });
    const final = (id: string, turn: string, offset: number) => ({
      role: "assistant",
      stopReason: "end_turn",
      content: "NO_REPLY",
      timestamp: ts + offset,
      __openclaw: native(id, turn),
    });
    const sent = {
      role: "assistant",
      stopReason: "toolUse",
      timestamp: ts + 1,
      __openclaw: native("sent", "send-wake"),
      content: [
        {
          type: "toolcall",
          id: "send",
          name: "mcp__openclaw__message",
          arguments: { action: "send", final: false, message: "Delivered answer" },
        },
        {
          type: "tool_result",
          tool_use_id: "send",
          name: "mcp__openclaw__message",
          is_error: false,
          content: [
            {
              type: "text",
              text: "Recorded reply in the current chat history via internal-ui. This send did not deliver it to an external channel.",
            },
          ],
        },
      ],
    };
    const delivery = {
      role: "assistant",
      content: "Delivered answer",
      timestamp: ts + 2,
      provider: "openclaw",
      model: "delivery-mirror",
      __openclaw: { id: "delivered", runId: "delivery-run" },
    };
    const command = (turn: string) => ({
      role: "assistant",
      stopReason: "toolUse",
      timestamp: ts + 6,
      __openclaw: native("cmd", turn),
      content: [
        { type: "toolcall", id: "check", name: "exec", arguments: { command: "git status" } },
        {
          type: "tool_result",
          tool_use_id: "check",
          name: "exec",
          is_error: false,
          content: "Clean",
        },
      ],
    });
    const session = {
      key: "agent:main:main",
      sessionId: "same-session",
      status: "done",
      lastRunId: "third-run",
      startedAt: ts + 10,
      endedAt: ts + 11,
      hasActiveRun: false,
    };
    const response = (kind: "delivered" | "silent" | "error") => {
      const split = kind !== "delivered";
      const turn = split ? "silent-wake" : "send-wake";
      const rows = [
        sent,
        ...(split ? [final("send-end", "send-wake", 3)] : []),
        command(turn),
        kind === "error"
          ? { ...final("check-end", turn, 7), content: "The check failed.", stopReason: "error" }
          : final("check-end", turn, 7),
        final("third-end", "third-wake", 11),
      ];
      const merged = mergeImportedChatHistoryMessages(
        { localMessages: [delivery], importedMessages: rows },
        new MemoryCliSessionHistoryIndex(),
      );
      const projected = projectChatDisplayMessagesWithState(merged);
      return { messages: projected.messages, activity: projected.activity, sessionInfo: session };
    };

    const messageId = (message: unknown) =>
      asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.externalId;
    const commandOf = (rows: readonly unknown[]) => rows.find((row) => messageId(row) === "cmd");
    const silent = response("silent");
    const control = response(neighbor);
    expect(commandOf(silent.messages)).toMatchObject({ __openclaw: { silentTurnActivity: true } });
    expect(commandOf(silent.messages)).not.toHaveProperty("__openclaw.runId");
    expect(silent.activity).toEqual(
      expect.arrayContaining([expect.objectContaining({ messageId: "cmd" })]),
    );
    expect(
      displayChatHistory({ messages: silent.messages }).some((row) => messageId(row) === "cmd"),
    ).toBe(false);
    expect(commandOf(control.messages)).toBeDefined();
    if (neighbor !== "silent") {
      const shown = displayChatHistory({ messages: control.messages });
      expect(shown).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            content: neighbor === "error" ? "The check failed." : "Delivered answer",
          }),
        ]),
      );
      expect(commandOf(control.messages)).not.toHaveProperty("__openclaw.silentTurnActivity");
      expect(commandOf(shown)).toBeDefined();
    }
    if (neighbor === "delivered") {
      const legacyMessages = silent.messages.map((row) => {
        const meta = asOptionalRecord(row["__openclaw"]);
        if (!meta?.silentTurnActivity) {
          return row;
        }
        const { silentTurnActivity: _marker, ...rest } = meta;
        return { ...row, __openclaw: rest };
      });
      expect({ ...silent, messages: legacyMessages }).toEqual(control);
    }
  },
);

it.each([
  {
    name: "starts",
    turns: sessionMessageTurns,
    shown: ["request", "work", "work-result", "notice"],
    unanswered: ["notice"],
  },
  {
    name: "starts and an empty row ends",
    turns: (startedAt: number) =>
      sessionMessageTurns(startedAt).map((row) =>
        asOptionalRecord(row["__openclaw"])?.id === "notice-end"
          ? Object.assign(row, { stopReason: "end_turn", content: [] })
          : row,
      ),
    shown: ["request", "work", "work-result", "notice", "notice-end"],
    unanswered: ["notice"],
  },
  {
    name: "joins",
    turns: joinedSessionMessageTurn,
    shown: ["joined", "later", "later-result"],
    unanswered: [],
  },
  {
    name: "arrives while a tool runs in",
    turns: sessionMessageDuringTool,
    shown: ["joined"],
    unanswered: ["joined"],
  },
  {
    name: "arrives while a tool for an earlier message runs in",
    turns: sessionMessagesAroundTool,
    shown: ["first", "check", "second", "check-result"],
    unanswered: ["second"],
  },
  {
    name: "gets only empty reasoning in",
    turns: (startedAt: number) =>
      sessionMessageTurns(startedAt).flatMap((row) =>
        idOf(row) === "work"
          ? [
              Object.assign(row, {
                stopReason: "length",
                content: [{ type: "thinking", thinking: "", thinkingSignature: "sig" }],
              }),
            ]
          : idOf(row) === "work-result"
            ? []
            : [row],
      ),
    unanswered: ["request", "notice"],
    showReasoning: true,
  },
])("keeps what a chat wrote after another session's message $name a silent turn", (example) => {
  const { messages } = projectChatDisplayMessagesWithState(example.turns(1700000000000));
  const history = displayChatHistory({ messages });
  if (example.shown) {
    expect(history.map(idOf)).toEqual(example.shown);
  }
  expect(notedMessageIds({ messages, showReasoning: example.showReasoning })).toEqual(
    example.unanswered,
  );
});

it.each([
  { tools: true, reasoning: false, activity: ["toolCall"], unanswered: ["notice"] },
  { tools: false, reasoning: false, activity: ["text", "toolCall"], unanswered: ["notice"] },
  { tools: false, reasoning: false, activity: ["toolCall"], unanswered: ["request", "notice"] },
  { tools: true, reasoning: false, activity: ["thinking"], unanswered: ["request", "notice"] },
  { tools: true, reasoning: true, activity: ["thinking"], unanswered: ["notice"] },
  {
    tools: false,
    reasoning: true,
    activity: ["thinking", "toolCall"],
    unanswered: ["request", "notice"],
  },
  {
    tools: false,
    reasoning: false,
    activity: ["thinking", "toolCall"],
    unanswered: ["request", "notice"],
  },
])(
  "notes session messages with no visible response ($activity, tools $tools, reasoning $reasoning)",
  ({ tools, reasoning, activity, unanswered }) => {
    const rows = sessionMessageTurns(1700000000000).filter(
      (row) => activity.includes("toolCall") || idOf(row) !== "work-result",
    );
    const work = rows.find((row) => idOf(row) === "work");
    assert(Array.isArray(work?.content));
    work.content = [{ type: "thinking", thinking: "Which job is stuck?" }, ...work.content].filter(
      (block) => activity.includes(String(asOptionalRecord(block)?.type)),
    );
    const { messages } = projectChatDisplayMessagesWithState(rows);
    expect(notedMessageIds({ messages, showToolCalls: tools, showReasoning: reasoning })).toEqual(
      unanswered,
    );
  },
);

const commentary = (label: Record<string, unknown>, tool = false) => ({
  content: [
    { type: "text", text: "Checking.", ...label },
    ...(tool ? [{ type: "toolCall", id: "work-call", name: "exec", arguments: {} }] : []),
  ],
});
const signed = (id?: string) => ({
  textSignature: JSON.stringify({ v: 1, ...(id ? { id } : {}), phase: "commentary" }),
});

it.each([
  { name: "commentary with an ID", work: commentary(signed("msg")), off: false, on: true },
  { name: "commentary without an ID", work: commentary(signed()), off: false, on: false },
  {
    name: "commentary without an ID beside a tool",
    work: commentary(signed(), true),
    off: false,
    on: false,
  },
  {
    name: "a commentary row beside a tool",
    work: { ...commentary({}, true), phase: "commentary" },
    off: true,
    on: true,
  },
])("shows $name or a no-response line, never neither", ({ work, off, on }) => {
  const rows = sessionMessageTurns(1700000000000)
    .filter((row) => idOf(row) !== "work-result")
    .map((row) => (idOf(row) === "work" ? Object.assign(row, work) : row));
  const { messages } = projectChatDisplayMessagesWithState(rows, {
    includeCommentaryFallbacks: true,
  });
  for (const [persistCommentary, shown] of [
    [false, off],
    [true, on],
  ] as const) {
    const props = { messages, persistCommentary, showToolCalls: false };
    expect(notedMessageIds(props)).toEqual(shown ? ["notice"] : ["request", "notice"]);
    expect(JSON.stringify(buildChatItems(createProps(props))).includes("Checking.")).toBe(shown);
  }
});

it.each([
  { showReasoning: false, unanswered: ["request", "notice"] },
  { showReasoning: true, unanswered: ["notice"] },
])(
  "counts reasoning in a final row without text: $showReasoning",
  ({ showReasoning, unanswered }) => {
    const rows = sessionMessageTurns(1700000000000)
      .filter((row) => !["work", "work-result"].includes(String(idOf(row))))
      .map((row) =>
        idOf(row) === "request-end"
          ? Object.assign(row, {
              stopReason: "end_turn",
              content: [{ type: "thinking", thinking: "Which job is stuck?" }],
            })
          : row,
      );
    const { messages } = projectChatDisplayMessagesWithState(rows);
    expect(notedMessageIds({ messages, showReasoning })).toEqual(unanswered);
  },
);

it.each([undefined, "msg"])("shows no response for reasoning beside commentary %s", (id) => {
  const thinking = { type: "thinking", thinking: "Which job is stuck?" };
  const rows = sessionMessageTurns(1700000000000)
    .filter((row) => idOf(row) !== "work-result")
    .map((row) =>
      idOf(row) === "work"
        ? Object.assign(row, { content: [thinking, ...commentary(signed(id)).content] })
        : row,
    );
  const { messages } = projectChatDisplayMessagesWithState(rows, {
    includeCommentaryFallbacks: true,
  });
  const props = { messages, showReasoning: true, persistCommentary: false };
  expect(notedMessageIds(props)).toEqual(["request", "notice"]);
});

it.each([
  "from a subagent marked hidden",
  "labelled as a subagent",
  "from a subagent known only by its session",
  "that is an old delivery failure",
])("keeps silent work hidden after a message %s", (kind) => {
  const rows = joinedSessionMessageTurn(1700000000000).map((row) => {
    if (idOf(row) !== "joined") {
      return row;
    }
    if (kind === "that is an old delivery failure") {
      return Object.assign(row, {
        content:
          "sessions_send delivery to agent:main:other failed. The target may not have received the message; retry or report the failure instead of assuming delivery succeeded.",
      });
    }
    if (kind === "from a subagent marked hidden") {
      return Object.assign(row, { display: false });
    }
    return kind === "labelled as a subagent"
      ? Object.assign(row, {
          provenance: { ...asOptionalRecord(row.provenance), sourceRole: "subagent" },
        })
      : row;
  });
  const { messages } = projectChatDisplayMessagesWithState(rows, {
    subagentCoordination: {
      isSubagentSession: () => kind === "from a subagent known only by its session",
      isSubagentRunMessage: () => false,
    },
  });
  expect(displayChatHistory({ messages })).toEqual([]);
});
