import { describe, expect, it } from "vitest";
import type { MessageGroup } from "../../lib/chat/chat-types.ts";
import { type AgentRunFrameRenderItem, coalesceAgentRunFrames } from "./chat-agent-run-grouping.ts";
import {
  message as chatMessage,
  messagesOf,
  signedText,
} from "./chat-thread-fixtures.test-support.ts";
import type {
  ActivityRunRenderItem,
  StreamRunRenderItem,
  WorkGroupRenderItem,
} from "./chat-turn-presentation.ts";
import { createAttachmentBlock } from "./components/chat-message.test-support.ts";

function group(
  role: "assistant" | "tool" | "user",
  key: string,
  runId: string | undefined,
  overrides: Record<string, unknown> = {},
): MessageGroup {
  const entry = chatMessage(role === "tool" ? "toolResult" : role, key, 1, overrides);
  return {
    kind: "group",
    key: `group:${key}`,
    role,
    visibleContent: "text",
    messages: [{ key, message: entry, hasVisibleContent: true }],
    timestamp: 1,
    isStreaming: false,
    ...(runId ? { runId } : {}),
  };
}

function userBoundary(sendId = "send-1"): MessageGroup {
  return group("user", `user:${sendId}`, undefined, {
    __openclaw: { id: `user:${sendId}`, idempotencyKey: `${sendId}:user` },
  });
}

function streamRun(
  runId: string,
  partKey: string,
  startedAt = 1,
  text?: string,
): StreamRunRenderItem {
  const common = { key: partKey, startedAt, runId };
  return {
    kind: "stream-run",
    key: `stream-run:${partKey}`,
    runId,
    parts: [
      text === undefined
        ? { kind: "reading-indicator", ...common }
        : { kind: "stream", ...common, text, isStreaming: true },
    ],
  };
}

const assistant = (key: string, overrides: Record<string, unknown>) =>
  group("assistant", key, "run-1", overrides);
const toolGroup = (key: string) => group("tool", key, "run-1");
const terminalContent = (block: unknown) => ({ stopReason: "stop", content: [block] });

function requireFrame(
  value: ReturnType<typeof coalesceAgentRunFrames>[number] | undefined,
): AgentRunFrameRenderItem {
  if (value?.kind !== "agent-run-frame") {
    throw new Error("expected an agent run frame");
  }
  return value;
}

describe("coalesceAgentRunFrames", () => {
  it.each([
    { label: "commentary", fields: { phase: "commentary" } },
    { label: "provider speech", fields: { __openclaw: { voiceTranscript: "provider-owned" } } },
    { label: "reasoning mirror", fields: { __openclaw: { mirrorOrigin: "codex-app-server" } } },
  ])("does not let stopped $label hide a later aborted tool step", ({ fields }) => {
    const receipt = assistant("nonterminal-message", { ...fields, stopReason: "stop" });
    const work = assistant("unfinished-work", { stopReason: "toolUse" });
    const messages = messagesOf([receipt, work]);
    for (const active of [false, true]) {
      const frame = requireFrame(
        coalesceAgentRunFrames([userBoundary(), receipt, work, toolGroup("step")], {
          messages: messages.map((message) => Object.assign({}, message, { runId: "run-1" })),
          activeRunIds: active ? ["run-1"] : [],
          session: { lastRunId: "run-1", abortedLastRun: true },
        })[1],
      );
      expect(frame.outcome.kind).toBe(active ? "active" : "interrupted");
    }
  });

  it.each(["interrupted", "yielded", "silent-terminal"] as const)(
    "classifies a persisted tool-use tail as %s without inventing a final answer",
    (state) => {
      const runId = "run-tail";
      const commentary = group("assistant", "Checking the fixture.", runId, {
        stopReason: "toolUse",
        __openclaw: { runId, turnTainted: true },
      });
      const terminal = { role: "assistant", stopReason: "stop", content: [], runId };
      const frame = requireFrame(
        coalesceAgentRunFrames(
          [userBoundary(runId), commentary, group("tool", "inspection", runId)],
          {
            messages: [
              ...messagesOf([commentary]),
              ...(state === "silent-terminal" ? [terminal] : []),
            ],
            session: { lastRunId: runId, abortedLastRun: state === "interrupted" },
          },
        )[1],
      );
      expect(frame.outcome).toEqual(
        state === "interrupted" ? { kind: state } : { kind: "completed", actionOwner: null },
      );
      expect(frame.parts).toHaveLength(2);
    },
  );

  it("keeps one lifecycle-stable frame key while preserving semantic part keys", () => {
    const runId = "run-1";
    const stream = streamRun(runId, "stream:run-1", 1, "Working on it.");
    const tool = group("tool", "tool:run-1", runId);
    const activity: ActivityRunRenderItem = {
      kind: "activity-run",
      key: "activity:tool:run-1",
      groups: [tool],
    };
    const final = group("assistant", "assistant:run-1", runId);
    const work: WorkGroupRenderItem = {
      kind: "work-group",
      key: "work:assistant:run-1",
      groups: [tool],
      durationMs: 1,
    };
    const boundary = userBoundary();

    const streaming = requireFrame(coalesceAgentRunFrames([boundary, stream])[1]);
    const tooling = requireFrame(coalesceAgentRunFrames([boundary, stream, activity])[1]);
    const history = requireFrame(coalesceAgentRunFrames([boundary, work, final])[1]);

    expect(streaming.key).toBe(tooling.key);
    expect(tooling.key).toBe(history.key);
    expect(history.key).toContain(JSON.stringify([runId, "send:send-1"]));
    expect(tooling.parts.map((part) => part.key)).toEqual([stream.key, activity.key]);
    expect(history.parts.map((part) => part.key)).toEqual([work.key, final.key]);
  });

  it("keeps the live send frame identity when a hidden boundary materializes in history", () => {
    const runId = "run-heartbeat-handoff";
    const stream = streamRun(runId, "reading:heartbeat-handoff");
    const live = requireFrame(coalesceAgentRunFrames([userBoundary(runId), stream])[1]);
    const persistedBoundary = group("assistant", "persisted-after-heartbeat", runId, {
      api: "cli",
      idempotencyKey: `cli-assistant:${runId}`,
      __openclaw: {
        id: "persisted-after-heartbeat",
        turnBoundary: true,
      },
    });
    const history = requireFrame(coalesceAgentRunFrames([persistedBoundary])[0]);

    expect(history.boundaryId).toBe(`send:${runId}`);
    expect(history.key).toBe(live.key);
  });

  it.each([
    {
      label: "continues the turn of the question it answers",
      reply: { openclawDelivery: { replyToId: "user:second" } },
      frames: [["run-2", "run-3"]],
    },
    {
      label: "gets its own frame when it answers an earlier question",
      reply: { openclawDelivery: { replyToId: "user:first" } },
      frames: [["run-2"], ["run-3"]],
    },
  ])("a woken reply $label", ({ reply, frames }) => {
    const wake = {
      kind: "notice" as const,
      key: "notice:wake",
      text: "",
      timestamp: 2,
      handoffBoundary: true as const,
      continuationSource: "exec" as const,
    };
    const items = coalesceAgentRunFrames([
      userBoundary("second"),
      group("assistant", "warehouse", "run-2"),
      wake,
      group("assistant", "orders", "run-3", reply),
    ]);
    expect(
      items
        .filter((item) => item.kind === "agent-run-frame")
        .map((item) =>
          requireFrame(item).parts.map((part) => (part.kind === "group" ? part.runId : undefined)),
        ),
    ).toEqual(frames);
  });

  it("keeps a system-initiated tool-only run in one stable frame", () => {
    const runId = "run-recovered";
    const boundaryId = `send:${runId}`;
    const recoveryNotice = {
      kind: "notice" as const,
      key: "notice:system-event",
      text: "Check the current workspace state.",
      timestamp: 1,
      startsTurn: true as const,
      boundaryId,
    };
    const first = group("tool", "recovered-tool-1", runId);
    const second = group("tool", "recovered-tool-2", runId);
    const historyActivity: ActivityRunRenderItem = {
      kind: "activity-run",
      key: "activity:recovered-tools",
      groups: [first, second],
    };

    const live = requireFrame(coalesceAgentRunFrames([recoveryNotice, first, second])[1]);
    const history = requireFrame(coalesceAgentRunFrames([recoveryNotice, historyActivity])[1]);

    expect(live.parts).toEqual([first, second]);
    expect(history.parts).toEqual([historyActivity]);
    expect(live.boundaryId).toBe(boundaryId);
    expect(history.key).toBe(live.key);
  });

  it("remounts a large live stream after steer without destabilizing ordinary frames", () => {
    const runId = "run-steered";
    const working = streamRun(runId, "working");
    const streamed = streamRun(runId, "working:after:steer-run", 2, "Large terminal response");

    expect(
      requireFrame(coalesceAgentRunFrames([userBoundary("steer-run"), working])[1]).key,
    ).not.toBe(requireFrame(coalesceAgentRunFrames([userBoundary("steer-run"), streamed])[1]).key);
  });

  it("does not compose across forwarded sessions_send input", () => {
    const boundary = assistant("forwarded", {
      provenance: { kind: "inter_session", sourceTool: "sessions_send" },
    });
    const items = coalesceAgentRunFrames([
      userBoundary(),
      group("assistant", "before", "run-1"),
      boundary,
      group("assistant", "after", "run-1"),
    ]);

    expect(items.map((item) => item.kind)).toEqual([
      "group",
      "agent-run-frame",
      "group",
      "agent-run-frame",
    ]);
    expect(items[2]).toBe(boundary);
    expect(requireFrame(items[1]).parts.map((part) => part.key)).toEqual(["group:before"]);
    expect(requireFrame(items[3]).parts.map((part) => part.key)).toEqual(["group:after"]);
    expect(requireFrame(items[1]).key).not.toBe(requireFrame(items[3]).key);
  });

  it.each([
    {
      name: "notice",
      boundary: { kind: "notice" as const, key: "notice", text: "Notice", timestamp: 2 },
    },
    { name: "metadata-less peer", boundary: group("user", "peer", undefined) },
  ])("gives a restored run segment a unique key after a $name boundary", ({ boundary }) => {
    const runId = "run-1";
    const restoredStream = streamRun(runId, "reading:restored", 3);
    const items = coalesceAgentRunFrames([
      userBoundary(),
      group("assistant", "before", runId),
      boundary,
      restoredStream,
    ]);
    const frames = items.filter(
      (item): item is AgentRunFrameRenderItem => item.kind === "agent-run-frame",
    );

    expect(frames).toHaveLength(2);
    expect(frames[0]?.key).not.toBe(frames[1]?.key);
    expect(frames[0]?.key).toBe(
      requireFrame(coalesceAgentRunFrames([userBoundary(), group("assistant", "before", runId)])[1])
        .key,
    );
  });

  it.each<[string, Record<string, unknown>, boolean, ("tool" | "speech")?]>([
    [
      "keyed commentary",
      {
        stopReason: "stop",
        openclawStreamFallback: {
          replacementText: "Checking.",
          source: "segment",
          itemId: "commentary",
        },
      },
      false,
      "tool",
    ],
    ["provider speech after answer", { stopReason: "stop" }, true, "speech"],
    [
      "Codex reasoning mirror",
      {
        stopReason: "stop",
        __openclaw: { mirrorOrigin: "codex-app-server", runId: "run-1" },
      },
      false,
      "tool",
    ],
    [
      "attachment final followed by work",
      {
        phase: "final_answer",
        content: [
          createAttachmentBlock(
            "https://example.test/report.pdf",
            "document",
            "report.pdf",
            "application/pdf",
          ),
        ],
      },
      true,
      "tool",
    ],
    [
      "image final",
      terminalContent({ type: "image", url: "https://example.test/image.png" }),
      true,
    ],
    [
      "omitted image final",
      terminalContent({ type: "image", omitted: true, bytes: 12 * 1024 }),
      true,
    ],
    [
      "reasoning-only final",
      terminalContent({ type: "thinking", thinking: "Considering." }),
      false,
    ],
    [
      "mixed-phase answer followed by work",
      {
        content: [
          signedText("Checking", "commentary", "commentary"),
          signedText("Finished.", "final_answer", "final_answer"),
        ],
      },
      true,
      "tool",
    ],
  ])(
    "records %s without deriving completion from the last part",
    (_, message, ownsActions, tail) => {
      const parts = [assistant("answer", message)];
      if (tail) {
        parts.push(
          tail === "tool"
            ? toolGroup("tool")
            : assistant("speech", {
                stopReason: "stop",
                __openclaw: { voiceTranscript: "provider-owned" },
              }),
        );
      }
      const frame = requireFrame(coalesceAgentRunFrames([userBoundary(), ...parts])[1]);
      expect(frame.outcome).toMatchObject({
        kind: "completed",
        actionOwner: ownsActions ? { key: "answer" } : null,
      });
    },
  );
  it("marks an interrupted partial failed for placement abort", () => {
    const partial = assistant("partial", {
      content: "Partial answer",
      stopReason: "stop",
      openclawAbort: { aborted: true },
    });
    const frame = requireFrame(coalesceAgentRunFrames([userBoundary(), partial])[1]);

    expect(frame.outcome).toEqual({ kind: "failed" });
  });

  it("keeps a promptless run in one stable frame while paused and as history loads", () => {
    const run = [
      group("assistant", "first-note", "run-2", { stopReason: "toolUse" }),
      group("tool", "first-step", "run-2"),
      group("assistant", "second-note", "run-2", { stopReason: "toolUse" }),
      group("tool", "second-step", "run-2"),
    ];
    const running = coalesceAgentRunFrames(run, { activeRunId: "run-2" });
    const paused = coalesceAgentRunFrames(run);
    const older: Parameters<typeof coalesceAgentRunFrames>[0] = [
      userBoundary(),
      { kind: "notice", key: "notice:resumed", text: "Resumed", timestamp: 1 },
      group("assistant", "older-answer", "run-1"),
    ];
    const withOlderHistory = coalesceAgentRunFrames([...older, ...run]);
    const streaming = coalesceAgentRunFrames([
      ...older,
      streamRun("run-2", "stream:first-note", 1, "first-note"),
    ]);

    expect(paused).toHaveLength(1);
    expect(requireFrame(paused[0]).parts).toEqual(run);
    expect(requireFrame(paused[0]).key).toBe(requireFrame(running[0]).key);
    expect(requireFrame(withOlderHistory.at(-1)).key).toBe(requireFrame(paused[0]).key);
    expect(requireFrame(streaming.at(-1)).key).toBe(requireFrame(paused[0]).key);
  });

  it("keeps a steered run in one frame after the steer while its next reply streams", () => {
    const before = [userBoundary("run-1"), toolGroup("before-steer"), userBoundary("steer")];
    const saved = group("assistant", "after-steer", "run-1");
    const stream = streamRun("run-1", "stream:next");
    const streaming = coalesceAgentRunFrames([...before, stream]);
    const both = coalesceAgentRunFrames([...before, saved, stream]);
    const settled = coalesceAgentRunFrames([...before, saved]);

    expect(both).toHaveLength(4);
    expect(requireFrame(both[1]).parts).toEqual([before[1]]);
    expect(requireFrame(both[3]).parts).toEqual([saved, stream]);
    expect(requireFrame(streaming[3]).key).toBe(requireFrame(both[3]).key);
    expect(requireFrame(settled[3]).key).toBe(requireFrame(both[3]).key);
  });

  it("leaves active search projections uncomposed", () => {
    const input = [userBoundary(), group("assistant", "match", "run-1")];

    expect(coalesceAgentRunFrames(input, { searchActive: true })).toBe(input);
  });
});
