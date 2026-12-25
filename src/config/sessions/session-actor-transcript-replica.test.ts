import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, describe, expect, it } from "vitest";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import type { SessionActorTranscriptRow } from "./session-actor-bounded-history.js";
import { createSessionActorCommittedOutcome } from "./session-actor-receipt.js";
import type { SessionActorHotState } from "./session-actor-state.types.js";
import {
  advanceSessionActorTranscriptReplica as advance,
  readSessionActorTranscriptContext as readContext,
  rewriteSessionActorTranscriptReplica as rewrite,
  seedSessionActorTranscriptContext as seed,
} from "./session-actor-transcript-replica.js";
import type { PreparedSessionTranscriptHydration } from "./session-history-read.types.js";
import { timedMessageEvent } from "./transcript-message.test-support.js";

type Bounded = Extract<PreparedSessionTranscriptHydration, { kind: "bounded" }>;
const limits = { maxBytes: 4096, maxEvents: 8 };
const sessionKey = "agent:main:test";
const message = (id: string, parentId: string | null, role: string) =>
  timedMessageEvent(id, parentId, "2026-10-12T00:00:00.000Z", {
    role,
    content: [{ type: "text", text: id }],
  });

function fixture() {
  const rows: SessionActorTranscriptRow[] = [
    { rawSeq: 0, event: { type: "session", id: "session", version: 3 }, serializedBytes: 100 },
    { rawSeq: 1, event: message("user", null, "user"), serializedBytes: 200 },
    { rawSeq: 2, event: message("reply", "user", "assistant"), serializedBytes: 300 },
  ];
  const hot: SessionActorHotState = {
    target: { database: { kind: "memory", handle: "test", incarnation: "test" }, sessionKey },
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
      watermark: { generation: "generation", maxSeq: 2 },
      version: { generation: "generation", rawSeq: 2, updatedAt: 1 },
      anchorsState: "resident",
      anchors: [],
      idempotency: [],
      modelContext: {
        kind: "resident",
        entries: [
          { rawSeq: 1, eventId: "user" },
          { rawSeq: 2, eventId: "reply" },
        ],
      },
    },
  };
  const prepared: Bounded = {
    kind: "bounded",
    residentRows: rows.map(({ rawSeq, serializedBytes }) => ({ rawSeq, serializedBytes })),
    snapshot: {
      version: { ...hot.transcript.version },
      activeLeafEntryId: "reply",
      opaqueParents: new Map(),
      parents: new Map([
        ["user", null],
        ["reply", "user"],
      ]),
      firstKeptRanges: new Map(),
      persistedSuffixStartSeq: 1,
      boundaryCount: 0,
      events: rows.map((row) => structuredClone(row.event)),
      cacheTtlProjectionPrefixes: [],
      serializedBytes: 600,
      totalEvents: 2,
      transcriptMutationAt: 1,
      truncated: false,
      completeActivePath: true,
    },
  };
  return { hot, rows, prepared };
}

function append(
  hot: SessionActorHotState,
  row: SessionActorTranscriptRow = {
    rawSeq: 3,
    event: message("next-user", "reply", "user"),
    serializedBytes: 400,
  },
  payload = true,
) {
  const after = structuredClone(hot);
  after.version = { ...after.version, sequence: after.version.sequence + 1 };
  after.transcript.version.rawSeq = row.rawSeq;
  after.transcript.version.updatedAt = 2;
  after.transcript.watermark.maxSeq = row.rawSeq;
  if (after.transcript.modelContext.kind === "resident") {
    after.transcript.modelContext.entries.push({
      rawSeq: row.rawSeq,
      eventId: isRecord(row.event) && typeof row.event.id === "string" ? row.event.id : null,
    });
  }
  return createSessionActorCommittedOutcome({
    phase: "appendTranscriptEvent",
    command: { commandId: "append", phaseId: "append" },
    before: hot,
    after,
    payloads: payload ? new Map([[row.rawSeq, row]]) : undefined,
    applied: { value: {}, reducers: [] },
  });
}

describe("actor transcript context replica", () => {
  it.each([false, true])("shares selected frozen payloads when truncated=%s", (truncated) => {
    const { hot, prepared } = fixture();
    prepared.snapshot.truncated = truncated;
    const retained = seed(undefined, hot, prepared, limits);
    const rows = retained?.context?.rows ?? retained?.context?.window?.rows;
    expect(rows).toHaveLength(3 - Number(truncated));
    const event = rows?.find((row) => isRecord(row.event) && row.event.id === "user")?.event;
    expect(event).toBe(prepared.snapshot.events[1]);
    expect(readContext(retained, hot, limits)?.snapshot.events[1]).toBe(event);
  });

  it("shares one immutable exact snapshot across seed and repeated readers", () => {
    const { hot, prepared } = fixture();
    delete prepared.residentRows;
    prepared.snapshot.firstKeptRanges.set("reply", { startIndex: 1, endIndex: 2 });
    const retained = seed(undefined, hot, prepared, limits);
    const first = readContext(retained, hot, limits);
    expect(first?.snapshot).toBe(prepared.snapshot);
    expect(readContext(retained, hot, limits)).toBe(first);
    expect(() => {
      first!.snapshot = structuredClone(prepared.snapshot);
    }).toThrow(TypeError);
    expect(() => {
      prepared.snapshot.firstKeptRanges.get("reply")!.startIndex = 0;
    }).toThrow(TypeError);
    expect(() => prepared.snapshot.parents.set("reply", null)).toThrow(TypeError);
    expect(() => prepared.snapshot.parents.delete("reply")).toThrow(TypeError);
  });

  it("advances a complete linear path using the receipt's stored byte sizes", () => {
    const { hot, prepared } = fixture();
    const retained = seed(undefined, hot, prepared, limits);
    const outcome = append(hot);
    const advanced = advance(retained, outcome);
    const result = readContext(advanced, outcome.receipt.postimage, limits);
    expect(result?.snapshot.events).toEqual([
      ...prepared.snapshot.events,
      message("next-user", "reply", "user"),
    ]);
    expect(result?.snapshot.serializedBytes).toBe(1000);
    expect(result?.snapshot.parents.get("next-user")).toBe("reply");
    expect(result?.snapshot.totalEvents).toBe(3);
    expect(result?.snapshot.activeLeafEntryId).toBe("next-user");
  });

  it("completes a fenced cold path from the receipt without replaying the current user", () => {
    const { hot, prepared } = fixture();
    const outcome = append(hot);
    const current = outcome.receipt.postimage;
    const admission: UserTurnTranscriptAdmissionReceipt = {
      agentId: "main",
      sessionId: "session",
      sessionKey,
      storePath: "/test/agent.db",
      generation: "generation",
      entryId: "next-user",
      rawSeq: 3,
      effectiveParentId: "reply",
      activeMessagePosition: 2,
      logicalTurnId: "turn",
      role: "user",
    };
    prepared.snapshot.version = { ...current.transcript.version };
    prepared.snapshot.totalEvents = 3;
    prepared.snapshot.transcriptMutationAt = 2;
    delete prepared.snapshot.completeActivePath;
    const retained = seed(advance(undefined, outcome), current, prepared, limits, admission);
    const fenced = readContext(retained, current, limits, admission);
    expect(fenced?.snapshot.events).toEqual(prepared.snapshot.events);
    expect(fenced?.snapshot.serializedBytes).toBe(600);
    expect(fenced?.snapshot.totalEvents).toBe(3);
    expect(fenced?.snapshot.activeLeafEntryId).toBe("reply");
    expect(fenced?.snapshot.completeActivePath).toBeUndefined();
    expect(readContext(retained, current, limits)?.snapshot.events).toHaveLength(4);
  });

  describe("with superseded system prompt entries", () => {
    const checkpoint = (id: string, parentId: string, data: unknown) => ({
      type: "custom",
      customType: "openclaw.system-prompt",
      id,
      parentId,
      timestamp: "2026-10-12T00:00:00.000Z",
      data,
    });
    // Path: user -> old prompt (skipped by the read) -> reply -> new prompt.
    function skipped(report = true) {
      const { hot, prepared } = fixture();
      const [header, user] = prepared.snapshot.events;
      const old = checkpoint("old-prompt", "user", { restart: false });
      hot.transcript.version.rawSeq = 4;
      hot.transcript.watermark.maxSeq = 4;
      prepared.snapshot = {
        ...prepared.snapshot,
        version: { ...hot.transcript.version },
        activeLeafEntryId: "new-prompt",
        parents: new Map([
          ["user", null],
          ["reply", "old-prompt"],
          ["new-prompt", "reply"],
        ]),
        opaqueParents: new Map([["old-prompt", "user"]]),
        events: [
          header,
          user,
          message("reply", "old-prompt", "assistant"),
          checkpoint("new-prompt", "reply", { restart: false, prefix: "new" }),
        ],
        totalEvents: 4,
        ...(report && { skippedPromptCheckpoints: [{ rawSeq: 2, event: old }] }),
      };
      prepared.residentRows = [0, 1, 3, 4].map((rawSeq) => ({ rawSeq, serializedBytes: 100 }));
      const next = {
        rawSeq: 5,
        event: message("next-user", "new-prompt", "user"),
        serializedBytes: 100,
      };
      return { hot, prepared, next };
    }

    it("keeps the history through the next append and still reports the skipped entry", () => {
      const { hot, prepared, next } = skipped();
      const outcome = append(hot, next);
      const advanced = advance(seed(undefined, hot, prepared, limits), outcome);
      const snapshot = readContext(advanced, outcome.receipt.postimage, limits)?.snapshot;
      expect(snapshot?.events).toEqual([...prepared.snapshot.events, next.event]);
      expect(snapshot?.parents.get("reply")).toBe("old-prompt");
      expect(snapshot).toMatchObject({
        totalEvents: 5,
        completeActivePath: true,
        skippedPromptCheckpoints: [{ rawSeq: 2, event: { id: "old-prompt" } }],
      });
    });

    it("treats a gap the read did not report as an incomplete history", () => {
      const { hot, prepared, next } = skipped(false);
      const retained = seed(undefined, hot, prepared, limits);
      expect(retained?.context?.rows).toBeUndefined();
      const outcome = append(hot, next);
      expect(
        readContext(advance(retained, outcome), outcome.receipt.postimage, limits),
      ).toBeUndefined();
    });

    it("reads again when a fence selects an entry whose payload was skipped", () => {
      const { hot, prepared } = skipped();
      const retained = seed(undefined, hot, prepared, limits);
      const fence = (rawSeq: number, effectiveParentId: string) => ({
        agentId: "main",
        sessionId: "session",
        sessionKey,
        storePath: "/test/agent.db",
        generation: "generation",
        entryId: "fence",
        rawSeq,
        effectiveParentId,
        activeMessagePosition: 1,
        logicalTurnId: "turn",
        role: "user" as const,
      });
      expect(readContext(retained, hot, limits, fence(4, "reply"))).toBeUndefined();
      expect(readContext(retained, hot, limits, fence(5, "new-prompt"))).toBeDefined();
    });
  });

  it("keeps rewritten metadata within the retained context and tail byte limits", () => {
    const { hot, prepared } = fixture();
    const event = message("next-user", "reply", "user");
    const appended = append(hot, { rawSeq: 3, event, serializedBytes: 400 });
    const retained = advance(seed(undefined, hot, prepared, limits), appended);
    const rewritten = {
      ...event,
      message: { ...event.message, __openclaw: { steerTargetRunId: "x".repeat(512 * 1024) } },
    };
    const postimage = structuredClone(appended.receipt.postimage);
    postimage.transcript.version.updatedAt = 3;
    const next = rewrite(retained, {
      before: appended.receipt.postimage.transcript.version,
      postimage,
      rows: [
        {
          rawSeq: 3,
          event: rewritten,
          serializedBytes: Buffer.byteLength(JSON.stringify(rewritten), "utf8") + 1,
        },
      ],
    });
    expect(readContext(next, postimage, limits)).toBeUndefined();
    expect(next?.tail).toEqual({ events: [], coveredAfterSeq: 3 });
  });

  it.each(["complete", "window", "exact"])(
    "rejects mutation of shared %s context payloads and navigation",
    (mode) => {
      const { hot, prepared } = fixture();
      if (mode !== "complete") {
        prepared.snapshot.truncated = true;
        delete prepared.snapshot.completeActivePath;
      }
      if (mode === "exact") {
        delete prepared.residentRows;
      }
      prepared.transcript = { anchors: [] };
      const expected = { kind: "bounded", snapshot: structuredClone(prepared.snapshot) };
      const retained = seed(undefined, hot, prepared, limits);
      const first = prepared.snapshot.events[1];
      assert(isRecord(first) && isRecord(first.message), "Expected a message fixture");
      const firstMessage = first.message;
      expect(() => {
        first.id = "mutated-input";
      }).toThrow(TypeError);
      expect(() => {
        firstMessage.role = "mutated-input";
      }).toThrow(TypeError);
      expect(() => {
        prepared.snapshot.events.length = 0;
      }).toThrow(TypeError);
      expect(() => prepared.snapshot.parents.clear()).toThrow(TypeError);
      const read = readContext(retained, hot, limits);
      if (mode !== "complete") {
        expect(read).toEqual(expected);
      }
      expect(read?.snapshot.events[1]).toEqual(message("user", null, "user"));
      expect(read?.snapshot.parents.get("reply")).toBe("user");
      const returned = read?.snapshot.events[1];
      assert(isRecord(returned) && isRecord(returned.message), "Expected a retained message");
      const returnedMessage = returned.message;
      expect(returned).toBe(first);
      expect(() => {
        returned.id = "mutated-output";
      }).toThrow(TypeError);
      expect(() => {
        returnedMessage.role = "mutated-output";
      }).toThrow(TypeError);
      expect(() => read?.snapshot.events.splice(0)).toThrow(TypeError);
      expect(() => read?.snapshot.parents.clear()).toThrow(TypeError);
      if (mode !== "complete") {
        expect(readContext(retained, hot, limits)).toEqual(expected);
      }
      expect(readContext(retained, hot, limits)?.snapshot.events[1]).toEqual(
        message("user", null, "user"),
      );
      expect(readContext(retained, hot, limits)?.snapshot.parents.get("reply")).toBe("user");
      expect(readContext(retained, hot, { ...limits, maxEvents: 7 })).toBeUndefined();
      const changed = structuredClone(hot);
      changed.transcript.version.updatedAt = 99;
      expect(readContext(retained, changed, limits)).toBeUndefined();
    },
  );

  it.each([
    "missing receipt",
    "control",
    "compaction",
    "branch summary",
    "unsupported",
    "excluded",
    "side append",
    "bytes",
    "count",
    "headerless count",
  ] as const)("falls back to the history reader after %s invalidates a complete path", (reason) => {
    const { hot, prepared } = fixture();
    if (reason === "headerless count") {
      prepared.snapshot.events.shift();
      prepared.residentRows = prepared.residentRows?.slice(1);
      prepared.snapshot.serializedBytes = 500;
    }
    const selectedLimits = {
      maxBytes: reason === "bytes" ? 650 : limits.maxBytes,
      maxEvents: reason === "count" || reason === "headerless count" ? 2 : limits.maxEvents,
    };
    const retained = seed(undefined, hot, prepared, selectedLimits);
    const outcome = append(
      hot,
      {
        rawSeq: 3,
        event:
          reason === "control"
            ? { type: "reset", id: "reset", parentId: "reply" }
            : {
                ...message("next-user", "reply", "user"),
                ...(reason === "compaction" ? { type: "compaction" } : {}),
                ...(reason === "branch summary" ? { type: "branch_summary" } : {}),
                ...(reason === "unsupported" ? { type: "plugin_control" } : {}),
                ...(reason === "side append" ? { appendMode: "side" } : {}),
                ...(reason === "excluded"
                  ? { message: { role: "user", content: "Hidden", excludeFromContext: true } }
                  : {}),
              },
        serializedBytes: 400,
      },
      reason !== "missing receipt",
    );
    const advanced = advance(retained, outcome);
    expect(readContext(advanced, outcome.receipt.postimage, selectedLimits)).toBeUndefined();
  });
});
