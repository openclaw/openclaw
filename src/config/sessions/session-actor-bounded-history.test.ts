import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { Logger } from "tslog";
import { expect, it, vi } from "vitest";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { buildSessionContext } from "../../../packages/agent-core/src/harness/session/session.js";
import { SessionManagerCore } from "../../agents/sessions/session-manager-core.js";
import { readSessionActorBoundedHistory } from "./session-actor-bounded-history.js";
import type { SessionActorHotState } from "./session-actor-state.types.js";
import {
  createRetainedPlacementHistory,
  createTightPlacementHistory,
  retainedPlacementOrders,
  timedMessageEvent,
} from "./transcript-message.test-support.js";

const timestamp = "2026-10-12T00:00:00.000Z";
const message = (id: string, parentId: string | null, content = id) =>
  timedMessageEvent(id, parentId, timestamp, { role: "user", content });

function hotState(lastSeq: number): SessionActorHotState {
  return {
    target: {
      database: { kind: "memory", handle: "test", incarnation: "test" },
      sessionKey: "k",
    },
    version: { epoch: "epoch", sequence: 1 },
    writeToken: "committed",
    dependencySessionIds: ["session"],
    entry: { sessionId: "session", updatedAt: 1 },
    hasBoard: false,
    participants: [],
    members: [],
    hasUnconsumedInputs: false,
    completionKeys: [],
    transcript: {
      watermark: { generation: "generation", maxSeq: lastSeq },
      version: { generation: "generation", rawSeq: lastSeq, updatedAt: 1 },
      anchorsState: "resident",
      anchors: [],
      idempotency: [],
      modelContext: { kind: "unavailable", reason: "projection", generation: "generation" },
    },
  };
}

it.each([1, 40])("retains settings outside the payload window with %s events", (maxEvents) => {
  const header = { type: "session", id: "session", version: 3 };
  const oldModel = {
    type: "model_change",
    id: "old-model",
    parentId: null,
    timestamp,
    provider: "test",
    modelId: "old",
  };
  const oldThinking = {
    type: "thinking_level_change",
    id: "old-thinking",
    parentId: "old-model",
    timestamp,
    thinkingLevel: "off",
  };
  const model = { ...oldModel, id: "model", parentId: "old-thinking", modelId: "selected" };
  const thinking = {
    ...oldThinking,
    id: "thinking",
    parentId: "model",
    thinkingLevel: "high",
  };
  const artifact = { ...model, id: "artifact", parentId: "thinking", provider: "openclaw" };
  const oversized = message("oversized", "artifact", "large".repeat(1000));
  const boundary = {
    type: "compaction",
    id: "boundary",
    parentId: "oversized",
    firstKeptEntryId: "thinking",
    summary: "Earlier work.",
    tokensBefore: 100,
    timestamp,
  };
  const events = [header, oldModel, oldThinking, model, thinking, artifact, oversized, boundary];
  const bytes = (event: unknown) => Buffer.byteLength(JSON.stringify(event)) + 1;
  const maxBytes = 2048;
  const { snapshot } = readSessionActorBoundedHistory(
    {
      hot: hotState(events.length - 1),
      events: events.map((event, rawSeq) => ({ event, rawSeq, serializedBytes: bytes(event) })),
    },
    { maxEvents, maxBytes },
  );
  expect(snapshot.events).toEqual([header, model, thinking, boundary]);
  expect(snapshot.serializedBytes).toBe(
    snapshot.events.reduce<number>((sum, event) => sum + bytes(event), 0),
  );
  expect(snapshot.serializedBytes).toBeLessThanOrEqual(maxBytes);
  expect(snapshot.firstKeptRanges.get("boundary")).toEqual({
    startIndex: 3,
    endIndex: 3,
    truncated: true,
  });
  expect(snapshot.truncated).toBe(true);
});

it.each(["compaction", "reset"] as const)(
  "hydrates the complete current window after %s without copying obsolete history",
  (type) => {
    const summary = "Previous work. ".repeat(100_000);
    const archived = Array.from({ length: 32 }, (_, index) =>
      message(`old-${index}`, index === 0 ? null : `old-${index - 1}`, "obsolete ".repeat(1000)),
    );
    const header = { type: "session", id: "session", version: 3 };
    const retained = message("retained", "old-31");
    const note = {
      type: "custom_message",
      id: "retained-note",
      parentId: "retained",
      customType: "note",
      content: "Keep this earlier note when updating the summary.",
      display: true,
      timestamp,
    };
    const branch = {
      type: "branch_summary",
      id: "retained-branch",
      parentId: "retained-note",
      fromId: "old-0",
      summary: "Earlier branch work.",
      timestamp,
    };
    const boundary = {
      type,
      id: "boundary",
      parentId: "retained-branch",
      firstKeptEntryId: "retained",
      timestamp,
      ...(type === "compaction" ? { summary, tokensBefore: 100_000 } : { reason: "reset" }),
    };
    const current = message("current", "boundary");
    const events = [header, ...archived, retained, note, branch, boundary, current];
    const lastSeq = events.length - 1;
    const hot = hotState(lastSeq);
    const { snapshot } = readSessionActorBoundedHistory(
      {
        hot,
        events: events.map((event, rawSeq) => ({
          rawSeq,
          event,
          serializedBytes: Buffer.byteLength(JSON.stringify(event)) + 1,
        })),
      },
      { compaction: true },
    );

    expect(snapshot.events).toEqual([
      header,
      retained,
      ...(type === "compaction" ? [note, branch] : []),
      boundary,
      current,
    ]);
    expect(snapshot.truncated).toBe(false);
    expect(snapshot.activeLeafEntryId).toBe("current");
    expect(snapshot.firstKeptRanges.get("boundary")).toEqual({
      startIndex: 1,
      endIndex: type === "compaction" ? 4 : 2,
    });
    if (type === "reset") {
      expect(snapshot.opaqueParents.get("retained-branch")).toBe("retained");
    }
  },
);

it.each([false, true])(
  "reserves background payload bytes before the ordinary suffix (placed=%s)",
  (placed) => {
    const header = { type: "session", id: "session", version: 3 };
    const pending = {
      type: "message",
      id: "pending",
      parentId: null,
      timestamp,
      message: {
        role: "assistant",
        provider: "openclaw",
        model: "automation-result",
        content: [{ type: "text", text: "Background accepted" }],
        excludeFromContext: true,
        openclawModelPlacement: "pending",
      },
    };
    const older = message("older", "pending", "old".repeat(400));
    const middle = message("middle", "older", "middle".repeat(200));
    const newest = message("newest", "middle", "newest".repeat(200));
    const placement = {
      type: "custom",
      id: "placement",
      parentId: "newest",
      timestamp,
      customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
      data: { afterEntryId: "newest", resultEntryIds: ["pending"] },
    };
    const events = [header, pending, older, middle, newest, ...(placed ? [placement] : [])];
    const bytes = (event: unknown) => Buffer.byteLength(JSON.stringify(event)) + 1;
    const maxBytes =
      bytes(header) + bytes(middle) + bytes(newest) + (placed ? bytes(placement) : 0);
    const { snapshot } = readSessionActorBoundedHistory(
      {
        hot: hotState(events.length - 1),
        events: events.map((event, rawSeq) => ({ event, rawSeq, serializedBytes: bytes(event) })),
      },
      { maxEvents: 10, maxBytes },
    );
    expect(snapshot.events).toEqual([header, pending, newest, ...(placed ? [placement] : [])]);
    expect(snapshot.serializedBytes).toBeLessThanOrEqual(maxBytes);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.activeLeafEntryId).toBe(placed ? "placement" : "newest");
  },
);

it.each(["none", "fits", "crowds"] as const)(
  "reserves the latest compaction ahead of newer rows but not required payloads (background=%s)",
  (background) => {
    const header = { type: "session", id: "session", version: 3 };
    const boundary = {
      type: "compaction",
      id: "boundary",
      parentId: "old",
      firstKeptEntryId: "old",
      summary: "Earlier work.",
      tokensBefore: 100,
      timestamp,
    };
    const checkpoint = (id: string, parentId: string) => ({
      type: "custom",
      id,
      parentId,
      timestamp,
      customType: "openclaw.system-prompt",
      data: { prefix: "p".repeat(4096), restart: false },
    });
    const bytes = (event: unknown) => Buffer.byteLength(JSON.stringify(event)) + 1;
    const middle = message(
      "middle",
      background === "none" ? "superseded" : "pending",
      "middle".repeat(400),
    );
    const newest = message("newest", "middle", "newest".repeat(400));
    const reply = message("reply", "newest");
    const latest = checkpoint("latest", "reply");
    const maxBytes =
      bytes(header) + bytes(boundary) + bytes(newest) + bytes(reply) + bytes(latest) - 1;
    const pending = {
      type: "message",
      id: "pending",
      parentId: "superseded",
      timestamp,
      message: {
        role: "assistant",
        provider: "openclaw",
        model: "automation-result",
        content: [{ type: "text", text: "" }],
        excludeFromContext: true,
        openclawModelPlacement: "pending",
      },
    };
    const pendingBytes =
      background === "crowds" ? maxBytes - bytes(header) - bytes(boundary) + 1 : bytes(newest) + 10;
    pending.message.content[0]!.text = "b".repeat(pendingBytes - bytes(pending));
    const events = [
      header,
      message("old", null),
      boundary,
      checkpoint("superseded", "boundary"),
      ...(background === "none" ? [] : [pending]),
      middle,
      newest,
      reply,
      latest,
    ];
    const { snapshot } = readSessionActorBoundedHistory(
      {
        hot: hotState(events.length - 1),
        events: events.map((event, rawSeq) => ({ event, rawSeq, serializedBytes: bytes(event) })),
      },
      { maxEvents: 10, maxBytes },
    );
    const expected = {
      none: [header, boundary, reply, latest],
      fits: [header, boundary, pending, latest],
      crowds: [header, pending],
    }[background];
    expect(snapshot.events).toEqual(expected);
    expect(snapshot.serializedBytes).toBe(
      expected.reduce((total, event) => total + bytes(event), 0),
    );
    expect(snapshot.truncated).toBe(true);
  },
);

it.each([
  {
    cut: "nothing",
    limits: { maxBytes: 4096, maxEvents: 5 },
    complete: true,
  },
  {
    cut: "events",
    limits: { maxBytes: 4096, maxEvents: 4 },
    complete: undefined,
  },
  {
    cut: "bytes",
    limits: { maxBytes: 350, maxEvents: 5 },
    complete: undefined,
  },
])("counts only skipped prompt entries as intentional when the limits cut $cut", (test) => {
  const prompt = (id: string, parentId: string) => ({
    type: "custom",
    customType: "openclaw.system-prompt",
    id,
    parentId,
    timestamp,
    data: { restart: false, prefix: "prompt text" },
  });
  const events = [
    message("first", null),
    message("second", "first"),
    prompt("prompt-1", "second"),
    message("third", "prompt-1"),
    prompt("prompt-2", "third"),
  ].map((event, rawSeq) => ({ rawSeq, event, serializedBytes: 100 }));
  const { snapshot } = readSessionActorBoundedHistory({ hot: hotState(4), events }, test.limits);
  expect(snapshot.completeActivePath).toBe(test.complete);
  expect(snapshot.truncated).toBe(!test.complete);
  // Navigation only: this snapshot is cloned out of memory storage, so a payload would be copied on every read.
  const navigation = { ...prompt("prompt-1", "second"), data: { restart: false } };
  expect(snapshot.skippedPromptCheckpoints).toEqual([{ rawSeq: 2, event: navigation }]);
});

it.each([
  { maxEvents: 5, truncated: undefined },
  { maxEvents: 3, truncated: true },
])(
  "reports lost kept history only when $maxEvents events cannot reach it",
  ({ maxEvents, truncated }) => {
    const prompt = (id: string, parentId: string) => ({
      type: "custom",
      customType: "openclaw.system-prompt",
      id,
      parentId,
      timestamp,
      data: { restart: false },
    });
    const events = [
      message("old", null),
      message("question", "old"),
      prompt("prompt-1", "question"),
      message("answer", "prompt-1"),
      {
        type: "compaction",
        id: "summary",
        parentId: "answer",
        firstKeptEntryId: "prompt-1",
        summary: "Earlier work.",
        tokensBefore: 100,
        timestamp,
      },
      message("next", "summary"),
      prompt("prompt-2", "next"),
    ].map((event, rawSeq) => ({ rawSeq, event, serializedBytes: 100 }));
    const { snapshot } = readSessionActorBoundedHistory(
      { hot: hotState(6), events },
      { maxBytes: 4096, maxEvents },
    );
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.firstKeptRanges.get("summary")?.truncated).toBe(truncated);
  },
);

it.each([
  { maxEvents: 4, truncated: undefined },
  { maxEvents: 2, truncated: true },
])(
  "compares chat order when $maxEvents events load a reply stored before its question",
  ({ maxEvents, truncated }) => {
    const events = [
      message("old", null),
      { ...message("answer", "question"), appendMode: "side" },
      { ...message("question", "old"), appendMode: "side" },
      {
        type: "leaf",
        id: "selected",
        parentId: "answer",
        targetId: "answer",
        appendParentId: "answer",
        timestamp,
      },
      {
        type: "compaction",
        id: "summary",
        parentId: "answer",
        firstKeptEntryId: "question",
        summary: "Earlier work.",
        tokensBefore: 100,
        timestamp,
      },
      message("next", "summary"),
    ].map((event, rawSeq) => ({ rawSeq, event, serializedBytes: 100 }));
    const { snapshot } = readSessionActorBoundedHistory(
      { hot: hotState(5), events },
      { maxBytes: 4096, maxEvents },
    );
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.firstKeptRanges.get("summary")?.truncated).toBe(truncated);
  },
);

it("keeps a summary-only checkpoint restored at the event limit", () => {
  const prompt = (id: string, parentId: string) => ({
    type: "custom",
    customType: "openclaw.system-prompt",
    id,
    parentId,
    timestamp,
    data: { restart: false },
  });
  const events = [
    message("old", null),
    {
      type: "compaction",
      id: "summary",
      parentId: "old",
      firstKeptEntryId: "summary",
      summary: "Earlier work.",
      tokensBefore: 100,
      timestamp,
    },
    message("question", "summary"),
    message("answer", "question"),
    prompt("prompt-1", "answer"),
    prompt("prompt-2", "prompt-1"),
    prompt("prompt-3", "prompt-2"),
    prompt("prompt-4", "prompt-3"),
  ].map((event, rawSeq) => ({ rawSeq, event, serializedBytes: 100 }));
  const { snapshot } = readSessionActorBoundedHistory(
    { hot: hotState(7), events },
    { maxBytes: 4096, maxEvents: 6 },
  );
  expect(snapshot.events.map((event) => (event as { id: string }).id)).toEqual([
    "summary",
    "question",
    "answer",
    "prompt-4",
  ]);
  expect(snapshot.truncated).toBe(true);
  expect(snapshot.firstKeptRanges.get("summary")).not.toHaveProperty("truncated");
});

it.each([false, true])(
  "keeps the newest turn when its later-stored placement exceeds the budget (summary last: %s)",
  (summaryStoredLast) => {
    const { events, bytes, limits, retained, serializedBytes } = createTightPlacementHistory(
      "session",
      summaryStoredLast,
    );
    const { snapshot } = readSessionActorBoundedHistory(
      {
        hot: hotState(events.length - 1),
        events: events.map((event, rawSeq) => ({ event, rawSeq, serializedBytes: bytes(event) })),
      },
      limits,
    );
    expect(snapshot.events).toEqual(retained);
    expect(snapshot.serializedBytes).toBe(serializedBytes);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.opaqueParents.get("marker")).toBe("summary");
    expect(snapshot.firstKeptRanges.get("summary")).toEqual({
      startIndex: 1,
      endIndex: 1,
      truncated: true,
    });
    const manager = new SessionManagerCore("/synthetic", undefined, snapshot.events, {
      ...snapshot,
      limits,
    });
    expect(manager.getBranch()[0]).toMatchObject({ id: "summary", firstKeptEntryId: "summary" });
  },
);

it.each([false, true])(
  "links a placed result across an injected compaction (stored before its parent: %s)",
  (reversed) => {
    const header = { type: "session", id: "session", version: 3 };
    const pending = {
      type: "message",
      id: "pending",
      parentId: null,
      timestamp,
      message: {
        role: "assistant",
        provider: "openclaw",
        model: "automation-result",
        content: [{ type: "text", text: "Background accepted" }],
        excludeFromContext: true,
        openclawModelPlacement: "pending",
      },
    };
    const boundary = {
      type: "compaction",
      id: "boundary",
      parentId: "kept",
      firstKeptEntryId: "kept",
      summary: "Earlier work.",
      tokensBefore: 100,
      timestamp,
    };
    const placement = {
      type: "custom",
      id: "placement",
      parentId: "boundary",
      timestamp,
      customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
      data: { afterEntryId: "kept", resultEntryIds: ["pending"] },
    };
    const next = message("next", "placement");
    const kept = message("kept", "pending");
    const stored = reversed
      ? [
          { ...boundary, appendMode: "side" },
          { ...kept, appendMode: "side" },
          { ...pending, appendMode: "side" },
          {
            type: "leaf",
            id: "selected",
            parentId: "boundary",
            targetId: "boundary",
            appendParentId: "boundary",
            timestamp,
          },
        ]
      : [pending, kept, boundary];
    const events = [header, ...stored, placement, next];
    const { snapshot } = readSessionActorBoundedHistory(
      {
        hot: hotState(events.length - 1),
        events: events.map((event, rawSeq) => ({
          event,
          rawSeq,
          serializedBytes: Buffer.byteLength(JSON.stringify(event)) + 1,
        })),
      },
      { maxEvents: 2, maxBytes: 16384 },
    );
    expect(snapshot.events).toEqual([header, stored[0], stored[2], placement, next]);
    expect(snapshot.opaqueParents.get("kept")).toBe("pending");
    expect(snapshot.firstKeptRanges.get("boundary")).toEqual({
      startIndex: 2,
      endIndex: 2,
      truncated: true,
    });
    const branch = new SessionManagerCore("/synthetic", undefined, snapshot.events, {
      ...snapshot,
      limits: { maxEvents: 2, maxBytes: 16384 },
    }).getBranch();
    expect(branch.find((entry) => entry.id === "boundary")).toMatchObject({
      firstKeptEntryId: "boundary",
    });
    expect(buildSessionContext(branch).messages).toMatchObject([
      { role: "compactionSummary", summary: "Earlier work." },
      { role: "assistant", content: pending.message.content },
      { role: "user", content: "next" },
    ]);
  },
);

it.each(retainedPlacementOrders)(
  "keeps the marker on the correct side of a compaction (%s)",
  (order) => {
    const { events, windows } = createRetainedPlacementHistory("session", order);
    for (const { limits, dropped, retained, range, firstKeptEntryId, messages } of windows) {
      const { snapshot } = readSessionActorBoundedHistory(
        {
          hot: hotState(events.length - 1),
          events: events.map((event, rawSeq) => ({
            event,
            rawSeq,
            serializedBytes: Buffer.byteLength(JSON.stringify(event)) + 1,
          })),
        },
        limits,
      );
      expect(snapshot.events).toEqual(retained);
      expect(snapshot.persistedSuffixStartSeq).toBe(1);
      expect(snapshot.firstKeptRanges.get("summary")).toEqual(range);
      const manager = new SessionManagerCore("/synthetic", undefined, snapshot.events, {
        ...snapshot,
        limits,
      });
      const branch = manager.getBranch();
      expect(branch.find((entry) => entry.id === "summary")).toMatchObject({ firstKeptEntryId });
      expect(manager.getHistoryGuardPressure(limits).historyDropped).toBe(dropped);
      expect(buildSessionContext(branch).messages).toMatchObject(messages);
    }
  },
);

it("keeps a later turn out of the summary range with no background results", () => {
  const summary = {
    type: "compaction",
    id: "summary",
    parentId: "kept",
    firstKeptEntryId: "kept",
    summary: "Earlier work.",
    tokensBefore: 100,
    timestamp,
  };
  const events = [
    message("kept", null),
    { ...message("next", "summary"), appendMode: "side" },
    summary,
    { type: "leaf", id: "pick", parentId: "summary", targetId: "next", timestamp },
  ];
  const limits = { maxEvents: 1, maxBytes: 4096 };
  const { snapshot } = readSessionActorBoundedHistory(
    {
      hot: hotState(events.length - 1),
      events: events.map((event, rawSeq) => ({ event, rawSeq, serializedBytes: 100 })),
    },
    limits,
  );
  expect(snapshot.events).toEqual([events[1], summary]);
  expect(snapshot.persistedSuffixStartSeq).toBe(1);
  expect(snapshot.firstKeptEventIndexes).toEqual([1, 0]);
  expect(snapshot.firstKeptRanges.get("summary")).toEqual({
    startIndex: 0,
    endIndex: 0,
    truncated: true,
  });
});

it("reports an unavailable background-result placement while fitting the window", () => {
  const header = { type: "session", id: "session", version: 3 };
  const first = message("entry-0", null);
  const placement = {
    type: "custom",
    id: "placement",
    parentId: "entry-0",
    customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
    data: { afterEntryId: "entry-0", resultEntryIds: ["ghost-result"] },
  };
  const events = [header, first, placement];
  const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
  try {
    readSessionActorBoundedHistory(
      {
        hot: hotState(events.length - 1),
        events: events.map((event, rawSeq) => ({
          event,
          rawSeq,
          serializedBytes: Buffer.byteLength(JSON.stringify(event)) + 1,
        })),
      },
      { maxEvents: 10, maxBytes: 16384 },
    );
    const reports = warn.mock.calls
      .map(([record]) => record as { event?: string })
      .filter((record) => record?.event === "background-result-placement-unavailable");
    expect(reports).toEqual([
      {
        event: "background-result-placement-unavailable",
        resultEntryIdHash: redactIdentifier("ghost-result"),
      },
    ]);
  } finally {
    warn.mockRestore();
  }
});
