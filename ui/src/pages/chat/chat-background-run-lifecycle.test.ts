import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { describe, expect, it } from "vitest";
import {
  messageSubagentCompletions,
  type SubagentCompletion,
} from "../../../../src/shared/subagent-completion.ts";
import { chatItemGroups } from "./chat-agent-run-grouping.ts";
import { agentRunFrameResumes } from "./chat-agent-run-resumes.ts";
import { resetWorkingProgress, resolveWorkingProgress } from "./chat-progress.ts";
import { buildChatItems } from "./chat-thread-build.ts";
import { createProps, makeMessage } from "./chat-thread.test-support.ts";
import { readProjectedContinuation } from "./chat-turn-boundary.ts";
import {
  projectTranscriptChain,
  projectTranscriptIndex,
} from "./components/chat-transcript-message-index.ts";
import { rememberLiveTerminalRun } from "./terminal-message-identity.ts";
import { resolveChatProjectionRunId } from "./tool-stream-snapshot.ts";

function toolRun(runId: string, offset = 0) {
  return [
    makeMessage(runId + "-user", offset + 1, { role: "user", runId }),
    makeMessage(runId + "-call", offset + 2, {
      runId,
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: runId + "-tool", name: "read", arguments: {} }],
    }),
    makeMessage(runId + "-result", offset + 3, {
      role: "toolResult",
      runId,
      toolCallId: runId + "-tool",
      toolName: "read",
      content: "Read completed.",
    }),
  ];
}
let nextSession = 0;
function fixture(messages: unknown[], activeRunIds: string[], localRunId: string | null = null) {
  const sessionKey = "background-proof-" + nextSession++;
  const runId = resolveChatProjectionRunId({ localRunId, activeRunIds, queue: [] });
  const items = buildChatItems(
    createProps({
      sessionKey,
      messages,
      runId,
      runActive: activeRunIds.length > 0,
      runWorking: activeRunIds.length > 0,
      streamStartedAt: 1,
      showToolCalls: true,
    }),
  );
  const options = {
    sessionKey,
    messages,
    activeRunId: runId,
    activeRunIds,
    runWorking: activeRunIds.length > 0,
    searchActive: false,
    showToolCalls: true,
  };
  return { items, options, runId, chain: projectTranscriptChain(items, options) };
}
const frames = (chain: ReturnType<typeof projectTranscriptChain>) =>
  chain.transcriptItems.filter((item) => item.kind === "agent-run-frame");

describe("background run lifecycle projection", () => {
  it.each([
    { status: "completed", active: false, prompt: true, frame: undefined },
    { status: "completed", active: false, prompt: false, frame: undefined },
    { status: "completed", active: true, prompt: true, frame: "active" },
    { status: "failed", active: false, prompt: true, frame: "completed" },
  ])(
    "projects reaction work with status=$status, active=$active, prompt loaded=$prompt",
    ({ status, active, prompt, frame }) => {
      const runId = "reaction";
      const callId = "reaction-call";
      const messages = [
        ...(prompt ? [makeMessage("prompt", 1, { role: "user", runId })] : []),
        makeMessage("call", 2, {
          runId,
          content: [
            { type: "toolCall", id: callId, name: "message", arguments: { action: "react" } },
          ],
          activity: [
            {
              itemId: `tool:${callId}`,
              toolCallId: callId,
              kind: "tool",
              name: "message",
              title: "React to message",
              phase: "end",
              status,
              hideFromChannelProgress: status === "completed",
            },
          ],
        }),
        ...(status === "failed"
          ? [
              makeMessage("result", 3, {
                role: "toolResult",
                runId,
                toolCallId: callId,
                toolName: "message",
                content: "Reaction failed.",
                isError: true,
              }),
            ]
          : []),
      ];
      const result = fixture(messages, active ? [runId] : []);
      expect(frames(result.chain).map(({ outcome }) => outcome.kind)).toEqual(frame ? [frame] : []);
      const index = projectTranscriptIndex(result.chain, new Map(), {
        assistantName: "Assistant",
        currentAgentId: "main",
      });
      expect(
        index.rows.some((row) => row.kind === "item" && row.item.kind === "activity-run"),
      ).toBe(false);
    },
  );

  it.each([false, true])(
    "keeps an active tool run without a local send, compaction=%s",
    (compaction) => {
      const messages = toolRun("background");
      if (compaction) {
        messages.unshift(
          makeMessage("compaction", 1, {
            role: "system",
            __openclaw: {
              id: "compaction",
              kind: "compaction",
              tokensBefore: 251440,
              tokensAfter: 67702,
            },
          }),
        );
      }
      const result = fixture(messages, ["background"]);
      expect(result.runId).toBeNull();
      expect(frames(result.chain)).toMatchObject([
        { runId: "background", outcome: { kind: "active" } },
      ]);
      expect(
        result.chain.transcriptItems.find((item) => item.kind === "stream-run")?.runId,
      ).toBeUndefined();
    },
  );

  it("tracks all active runs without assigning a foreground or reviving unrelated work", () => {
    const messages = [...toolRun("one"), ...toolRun("two", 10), ...toolRun("old", 20)];
    const result = fixture(messages, ["two", "one"]);
    expect(result.runId).toBeNull();
    expect(frames(result.chain).map((frame) => [frame.runId, frame.outcome.kind])).toEqual([
      ["one", "active"],
      ["two", "active"],
      ["old", "completed"],
    ]);
  });

  it.each([
    {
      name: "canonical empty final",
      fields: {
        content: [],
        stopReason: "toolUse",
        __openclaw: { runId: "background", runTerminal: true },
      },
    },
    { name: "silent stop", fields: { content: [], stopReason: "stop" } },
    { name: "explicit final answer", fields: { content: "Done.", phase: "final_answer" } },
    { name: "error", fields: { content: [], stopReason: "error" } },
    { name: "abort metadata", fields: { content: [], openclawAbort: { aborted: true } } },
  ])("does not revive $name from a stale active list", ({ fields }) => {
    const terminal = makeMessage("terminal", 4, { runId: "background", ...fields });
    const result = fixture([...toolRun("background"), terminal], ["background"]);
    expect(frames(result.chain)).toHaveLength(1);
    expect(frames(result.chain).every((frame) => frame.outcome.kind !== "active")).toBe(true);
  });

  it.each([undefined, "aborted", "error", "timeout"] as const)(
    "honors a live terminal with disposition %s",
    (disposition) => {
      const terminal = rememberLiveTerminalRun(
        makeMessage("terminal", 4, {
          runId: "background",
          content: [],
          stopReason: "toolUse",
        }),
        "background",
        disposition,
      );
      const result = fixture([...toolRun("background"), terminal], ["background"]);
      expect(frames(result.chain)).toHaveLength(1);
      expect(frames(result.chain).every((frame) => frame.outcome.kind !== "active")).toBe(true);
    },
  );

  it.each([
    { name: "commentary", fields: { phase: "commentary" } },
    {
      name: "keyed stream",
      fields: { openclawStreamFallback: { itemId: "progress", source: "segment" } },
    },
    {
      name: "reasoning mirror",
      fields: { __openclaw: { runId: "background", mirrorOrigin: "codex-app-server" } },
    },
    {
      name: "provider speech",
      fields: { __openclaw: { runId: "background", voiceTranscript: "provider-owned" } },
    },
  ])("does not mistake stopped $name for a terminal", ({ fields }) => {
    const progress = makeMessage("progress", 1, {
      runId: "background",
      stopReason: "stop",
      ...fields,
    });
    const result = fixture([progress, ...toolRun("background", 1)], ["background"]);
    expect(frames(result.chain).length).toBeGreaterThan(0);
    expect(
      frames(result.chain)
        .filter((frame) => frame.runId === "background")
        .every((frame) => frame.outcome.kind === "active"),
    ).toBe(true);
  });

  it("invalidates cached frames when only active membership changes", () => {
    const messages = [...toolRun("one"), ...toolRun("two", 10)];
    const result = fixture(messages, ["one"]);
    const first = frames(result.chain);
    const activeRunIds = result.options.activeRunIds;
    activeRunIds.splice(0, 1, "two");
    const second = frames(projectTranscriptChain(result.items, result.options));
    expect(first.map((frame) => frame.outcome.kind)).toEqual(["active", "completed"]);
    expect(second.map((frame) => frame.outcome.kind)).toEqual(["completed", "active"]);
    expect(second.map((frame) => frame.key)).toEqual(first.map((frame) => frame.key));
    activeRunIds.length = 0;
    expect(
      frames(projectTranscriptChain(result.items, result.options)).map(
        (frame) => frame.outcome.kind,
      ),
    ).toEqual(["completed", "completed"]);
  });
});

describe("self-woken continuation projection", () => {
  const row = (id: string, seq: number, runId: string, fields: Record<string, unknown> = {}) =>
    makeMessage(id, seq, { runId, timestamp: seq * 60_000, ...fields });
  const answeredTurn = (content = "Long final answer") => [
    row("ask", 1, "ask", { role: "user", content: "Review the change" }),
    row("answer", 2, "ask", { content, stopReason: "stop" }),
  ];
  function historyFrames(sessionKey: string, messages: unknown[], showToolCalls = true) {
    const items = buildChatItems(createProps({ sessionKey, messages, showToolCalls }));
    return frames(
      projectTranscriptChain(items, {
        sessionKey,
        messages,
        runWorking: false,
        searchActive: false,
      }),
    );
  }
  const wake = (source: string, seq: number, runId: string) =>
    row(`${runId}-call`, seq, runId, {
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: `${runId}-tool`, name: "exec", arguments: {} }],
      __openclaw: {
        id: `${runId}-call`,
        seq,
        runId,
        ...(source === "subagent" ? {} : { turnBoundary: true }),
        continuation: { source },
      },
    });
  const result = (seq: number, runId: string) =>
    row(`${runId}-result`, seq, runId, {
      role: "toolResult",
      toolCallId: `${runId}-tool`,
      toolName: "exec",
      content: "done",
    });
  const settleReceipt = (completions: SubagentCompletion[], seq = 3, runId = "settle") =>
    row(`receipt-${seq}`, seq, runId, {
      phase: "commentary",
      content: [{ type: "subagent_completion" }],
      subagentCompletions: completions,
      __openclaw: {
        id: `receipt-${seq}`,
        seq,
        runId,
        continuation: { source: "subagent" },
      },
    });

  it("continues the answered block below a Resumed rule per wake, until the next prompt", () => {
    const sessionKey = "agent:main:dashboard:continuation";
    const messages = [
      ...answeredTurn(),
      wake("exec", 3, "late"),
      result(4, "late"),
      wake("subagent", 5, "settle"),
      result(6, "settle"),
      row("settled", 7, "settle", { content: "Child finished; all good.", stopReason: "stop" }),
      row("next", 8, "next", { role: "user", content: "Thanks" }),
      row("reply", 9, "next", { content: "Anytime.", stopReason: "stop" }),
    ];
    const [first, second, ...rest] = historyFrames(sessionKey, messages);
    expect(rest).toEqual([]);
    expect(first!.parts.map((part) => [part.kind, chatItemGroups(part)[0]?.runId])).toEqual([
      ["group", "ask"],
      ["activity-run", "late"],
      ["activity-run", "settle"],
      ["group", "settle"],
    ]);
    expect(
      first!.parts.map((part) =>
        readProjectedContinuation(chatItemGroups(part)[0]?.messages[0]?.message),
      ),
    ).toEqual([undefined, "exec", "subagent", undefined]);
    expect(second!.runId).toBe("next");
  });

  it("keeps the Resumed rule when tool calls hide the row that carries it", () => {
    const sessionKey = "agent:main:dashboard:continuation-hidden-tools";
    const messages = [
      ...answeredTurn(),
      wake("exec", 3, "late"),
      result(4, "late"),
      row("late-answer", 5, "late", { content: "Command finished.", stopReason: "stop" }),
    ];
    const [first, ...rest] = historyFrames(sessionKey, messages, false);
    expect(rest).toEqual([]);
    expect(
      first!.parts.map((part) =>
        readProjectedContinuation(chatItemGroups(part)[0]?.messages[0]?.message),
      ),
    ).toEqual([undefined, "exec", undefined]);
  });

  it("keeps the Resumed rule on the opening row of an answer split into rows", () => {
    const sessionKey = "agent:main:dashboard:continuation-split";
    const messages = [
      row("ask", 1, "ask", { role: "user", content: "Review the change" }),
      ...Array.from({ length: 40 }, (_reply, index) =>
        row(`step-${index}`, index + 2, "ask", index === 39 ? { stopReason: "stop" } : {}),
      ),
      row("woken", 42, "late", {
        __openclaw: {
          id: "woken",
          seq: 42,
          runId: "late",
          turnBoundary: true,
          continuation: { source: "exec" },
        },
      }),
      row("late-1", 43, "late"),
      row("late-2", 44, "late"),
      row("late-answer", 45, "late", { stopReason: "stop" }),
    ];
    const items = buildChatItems(createProps({ sessionKey, messages, showToolCalls: true }));
    const chain = projectTranscriptChain(items, {
      sessionKey,
      messages,
      runWorking: false,
      searchActive: false,
    });
    const props = { assistantName: "Assistant", currentAgentId: "main" };
    const { rows } = projectTranscriptIndex(chain, new Map(), props);
    const resumed = rows.flatMap((entry) => {
      if (entry.kind !== "item" || entry.item.kind !== "agent-run-frame" || !entry.item.fragment) {
        return [];
      }
      const resumes = agentRunFrameResumes(entry.item.fragment.source);
      return entry.item.parts.flatMap((part) => {
        const source = resumes.get(`${part.kind}:${part.key}`)?.source;
        const opening = readProjectedContinuation(chatItemGroups(part)[0]?.messages[0]?.message);
        return source ? [[source, opening]] : [];
      });
    });
    expect(resumed).toEqual([["exec", "exec"]]);
  });

  it.each(["worker", "steer", "child chat"])("keeps a %s settle in the answered block", (kind) => {
    const steer = kind === "steer";
    const interactive = kind === "child chat";
    const completion = { runId: "child", sessionKey: "agent:main:subagent:w", label: "W" };
    const other = { runId: "other", sessionKey: "agent:main:subagent:other", label: "Other" };
    const messages = [
      ...answeredTurn(),
      settleReceipt([
        interactive
          ? { runId: "child", sessionKey: "agent:main:dashboard:planning", label: "Planning" }
          : completion,
      ]),
      ...(steer
        ? [
            row("steered", 4, "settle", {
              phase: "commentary",
              content: [{ type: "subagent_completion" }],
              subagentCompletions: [other],
            }),
          ]
        : []),
      row("settled", 5, "settle", { content: "All good.", stopReason: "stop" }),
    ];
    for (const showToolCalls of [true, false]) {
      const sessionKey = `agent:main:dashboard:settle-receipt-${steer}-${interactive}-${showToolCalls}`;
      const [first, ...rest] = historyFrames(sessionKey, messages, showToolCalls);
      expect(rest).toEqual([]);
      expect(
        first!.parts.map((part) =>
          readProjectedContinuation(chatItemGroups(part)[0]?.messages[0]?.message),
        ),
      ).toContain("subagent");
      if (showToolCalls) {
        expect(
          first!.parts
            .flatMap(chatItemGroups)
            .flatMap((group) =>
              group.messages.map(({ message }) => messageSubagentCompletions(message)),
            )
            .filter((completions) => completions.length),
        ).toEqual(interactive ? [] : [steer ? [completion, other] : [completion]]);
      }
    }
  });

  it.each([
    {
      name: "gives each of two results its own answer",
      messages: [
        settleReceipt([], 3, "first"),
        row("first-answer", 4, "first", { content: "First is done.", stopReason: "stop" }),
        settleReceipt([], 5, "second"),
        row("second-answer", 6, "second", { content: "Second is done.", stopReason: "stop" }),
      ],
      expected: { ask: undefined, first: "subagent", second: "subagent" },
    },
    {
      name: "keeps an unanswered result off an unrelated turn",
      messages: [
        settleReceipt([], 3, "unanswered"),
        row("nightly", 4, "automation", { content: "Nightly report.", stopReason: "stop" }),
      ],
      expected: { ask: undefined, automation: undefined },
    },
  ])("$name", ({ name, messages, expected }) => {
    const shown = historyFrames(`agent:main:dashboard:${name}`, [...answeredTurn(), ...messages]);
    const groups = shown.flatMap((frame) => frame.parts.flatMap(chatItemGroups));
    expect(
      Object.fromEntries(
        groups.map((group) => [group.runId, readProjectedContinuation(group.messages[0]?.message)]),
      ),
    ).toEqual(expected);
  });

  it("keeps a silent child-chat receipt with its live turn and away from the next run", () => {
    const sessionKey = "agent:main:dashboard:quiet-settle";
    const beforeReply = [...answeredTurn("I will check with the other chat."), settleReceipt([])];
    for (const streaming of [false, true]) {
      const live = buildChatItems(
        createProps({
          sessionKey,
          messages: beforeReply,
          runId: streaming ? "settle" : null,
          soleActiveRunId: "settle",
          stream: streaming ? "Continuing the review." : null,
          streamStartedAt: streaming ? 4 * 60_000 : null,
          runWorking: true,
          showToolCalls: true,
        }),
      );
      expect(
        frames(
          projectTranscriptChain(live, {
            sessionKey,
            messages: beforeReply,
            activeRunId: streaming ? "settle" : null,
            activeRunIds: ["settle"],
            runWorking: true,
            searchActive: false,
          }),
        ).map(({ runId, outcome }) => [runId, outcome.kind]),
      ).toEqual([["settle", "active"]]);
    }

    const messages = [
      ...beforeReply,
      row("worker", 5, "announce", {
        phase: "commentary",
        content: [{ type: "subagent_completion" }],
        subagentCompletions: [{ runId: "worker", sessionKey: "agent:main:subagent:review" }],
      }),
      row("done", 6, "announce", { content: "The release review is done.", stopReason: "stop" }),
    ];
    expect(historyFrames(sessionKey, messages).map(({ runId }) => runId)).toEqual([
      "ask",
      "announce",
    ]);
  });

  it.each(["exec", "restart", "subagent"] as const)(
    "places a live %s wake's tool row where the saved one goes",
    (source) => {
      const messages = [
        row("ask", 1, "ask", { role: "user", content: "Review the change" }),
        row("ask-call", 2, "ask", {
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "ask-tool", name: "exec", arguments: {} }],
        }),
        result(3, "ask"),
      ];
      const shape = (blocks: ReturnType<typeof frames>) =>
        blocks.map(({ parts }) =>
          parts
            .filter((part) => part.kind !== "stream-run")
            .map((part) => chatItemGroups(part).map((group) => group.runId)),
        );
      const sessionKey = `agent:main:dashboard:live-wake-tools-${source}`;
      const items = buildChatItems(
        createProps({
          sessionKey,
          messages,
          runId: "late",
          soleActiveRunId: "late",
          liveContinuation: { runId: "late", source, startedAt: 4 * 60_000 },
          toolMessages: [
            {
              role: "assistant",
              toolCallId: "late-tool",
              runId: "late",
              content: [{ type: "toolcall", name: "exec", arguments: {} }],
              timestamp: 4 * 60_000,
            },
          ],
          runWorking: true,
          showToolCalls: true,
        }),
      );
      const live = frames(
        projectTranscriptChain(items, {
          sessionKey,
          messages,
          activeRunId: "late",
          activeRunIds: ["late"],
          runWorking: true,
          searchActive: false,
        }),
      );
      const saved = historyFrames(`${sessionKey}-saved`, [...messages, wake(source, 4, "late")]);
      expect(saved).toHaveLength(1);
      expect(shape(live)).toEqual(shape(saved));
    },
  );

  it("keeps a background wake in the answered block from its first live event", () => {
    const sessionKey = "agent:main:dashboard:live-wake";
    const liveFrames = (
      messages: unknown[],
      stream: string | null,
      runId: string | null = "late",
    ) => {
      const items = buildChatItems(
        createProps({
          sessionKey,
          messages,
          runId,
          soleActiveRunId: "late",
          liveContinuation: { runId: "late", source: "exec", startedAt: 3 * 60_000 },
          stream,
          streamStartedAt: 3 * 60_000,
          runWorking: true,
          showToolCalls: true,
        }),
      );
      return frames(
        projectTranscriptChain(items, {
          sessionKey,
          messages,
          activeRunId: runId,
          activeRunIds: ["late"],
          runWorking: true,
          searchActive: false,
        }),
      );
    };
    const blocks = (...input: Parameters<typeof liveFrames>) =>
      liveFrames(...input).map(({ key }) => key);
    const wakes = (frame: ReturnType<typeof frames>[number] | undefined) => [
      ...(frame?.wakes?.values() ?? []),
    ];
    const opened = [{ source: "exec", timestamp: 3 * 60_000 }];
    expect(wakes(liveFrames(answeredTurn(), null)[0])).toEqual(opened);
    expect(wakes(liveFrames(answeredTurn(), "Command finished.")[0])).toEqual(opened);
    const saved = [...answeredTurn(), wake("exec", 3, "late"), result(4, "late")];
    const [block] = blocks(saved, null);
    expect(blocks(answeredTurn(), null)).toEqual([block]);
    expect(blocks(answeredTurn(), "Command finished.")).toEqual([block]);
    for (const stream of [null, "Command finished."]) {
      resetWorkingProgress();
      resolveWorkingProgress(sessionKey, "ask", 60_000, [], [], []);
      expect(liveFrames(answeredTurn(), stream, null)).toMatchObject([
        { key: block, runId: "late", outcome: { kind: "active" } },
      ]);
    }
    expect(blocks(saved, "Command finished.")).toEqual([block]);

    const steered = [
      ...answeredTurn(),
      row("next", 3, "next", { role: "user", content: "Also check the docs" }),
    ];
    expect(blocks(steered, "Command finished.")).toHaveLength(2);

    const answeredNext = [
      ...steered,
      row("reply", 4, "next", { content: "Docs are fine", stopReason: "stop" }),
    ];
    const savedLate = [...answeredNext, wake("exec", 5, "late"), result(6, "late")];
    const settled = blocks(savedLate, null);
    expect(settled).toHaveLength(2);
    expect(blocks(answeredNext, "Command finished.")).toEqual(settled);
  });

  it("opens an agent turn for a completion that arrives after the answer", () => {
    const completion = { runId: "child", sessionKey: "agent:main:subagent:w", label: "W" };
    const messages = [
      ...answeredTurn(),
      row("receipt", 3, "announce", {
        phase: "commentary",
        content: [{ type: "subagent_completion" }],
        subagentCompletions: [completion],
      }),
      row("reported", 4, "announce", { content: "W found the cause.", stopReason: "stop" }),
    ];
    for (const visible of [messages.slice(0, 3), messages]) {
      const sessionKey = `agent:main:dashboard:late-receipt-${visible.length}`;
      expect(
        historyFrames(sessionKey, visible).map((frame) => [
          frame.runId,
          frame.parts
            .flatMap(chatItemGroups)
            .flatMap((group) =>
              group.messages.map(({ message }) => readSessionMessageIdentity(message)?.id),
            ),
        ]),
      ).toEqual([
        ["ask", ["answer"]],
        ["announce", visible.slice(2).map((message) => readSessionMessageIdentity(message)?.id)],
      ]);
    }
  });
});
