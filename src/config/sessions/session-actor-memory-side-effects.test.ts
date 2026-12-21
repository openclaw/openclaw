import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { openContextEngineTurnOutboxWorkerStore } from "../../agents/harness/context-engine-turn-outbox-store.js";
import { drainContextEngineTurnOutbox } from "../../agents/harness/context-engine-turn-outbox.js";
import type { ContextEngine } from "../../context-engine/types.js";
import { recordMessageToolRunOutcome } from "../../infra/message-tool-run-outcome-store.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { createSqliteTrajectoryRuntimeSink } from "../../trajectory/runtime-store-writer.js";
import {
  loadSqliteTrajectoryRuntimeEvents,
  loadSqliteTrajectoryRuntimeEventRowsSync,
} from "../../trajectory/runtime-store.sqlite.js";
import { createTrajectoryRuntimeRecorder } from "../../trajectory/runtime.js";
import type { TrajectoryEvent } from "../../trajectory/types.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  upsertSessionEntryCore,
} from "./session-accessor.js";
import { createSessionActorMemoryConversations } from "./session-actor-memory-conversation-contract.js";
import {
  actorLifetime as actorAuthority,
  authority,
  memoryOwnerFixture,
  type MemoryOwner,
} from "./session-actor-memory-family.test-support.js";
import { memorySessionActorOwners } from "./session-actor-memory-owner.js";
import { failSessionActorMemoryPublication } from "./session-actor-memory-publication.test-support.js";
import { mutateSessionActorMemorySideEffects } from "./session-actor-memory-side-effects.js";
import { createSessionActorMemoryState } from "./session-actor-memory-state.js";
import type { SessionActorMemoryStorageContext } from "./session-actor-memory-storage-context.js";
import { runWithSessionActorStorage } from "./session-actor-storage-binding.js";
import type {
  SessionActorStorageOutcome,
  SessionActorStorageWrites,
} from "./session-actor-storage-contract.js";
import type { TranscriptTurnBoundary } from "./transcript-entry-anchor.js";

const memoryIO = await vi.hoisted(
  () => import("../../test-utils/memory-session-io-guard.test-support.js"),
);
vi.mock("node:sqlite", memoryIO.sqlite("Memory side data opened SQLite"));
vi.mock("node:worker_threads", memoryIO.worker("Memory side data allocated a worker"));

const env = { OPENCLAW_STATE_DIR: "/synthetic/side-data" };
const location = {
  agentId: "main",
  path: resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env }),
};
const filter = { engineId: "test" };
const publishLimits = { maxEvents: 10, maxBytes: 10_000 };
const openFixture = memoryOwnerFixture(location, () => memorySessionActorOwners.reset());

function committed<T>(outcome: SessionActorStorageOutcome<T>): T {
  assert(outcome.kind === "committed", "Expected a committed storage command");
  return outcome.value;
}

async function fixture(suffix = "one", existingOwner?: MemoryOwner) {
  const sessionKey = `agent:main:dashboard:incognito-side-${suffix}`;
  const sessionId = `session-${suffix}`;
  const { owner, actor, store: storage } = await openFixture(sessionKey, existingOwner);
  const binding = { ...location, actor, authority };
  const storageScope = {
    agentId: location.agentId,
    env,
    storePath: location.path,
    sessionKey,
    sessionId,
  };
  const scope = { ...storageScope, sessionActor: binding };
  const mutate = async <K extends keyof SessionActorStorageWrites>(
    type: K,
    input: SessionActorStorageWrites[K]["input"],
  ) => committed(await storage.mutate({ type, input }, authority));
  await mutate("session.metadata.initialize", {
    scope: storageScope,
    entry: { sessionId, updatedAt: 1, incognito: true },
  });
  const message = async (id: string, role: "user" | "assistant", text: string) => {
    await mutate("session.metadata.append", {
      scope: storageScope,
      event: {
        type: "message",
        id,
        parentId: null,
        timestamp: "2026-10-11T00:00:00.000Z",
      },
      message: {
        messageJson: JSON.stringify({ role, content: text, timestamp: 1 }),
        cwd: "/synthetic",
        validateTurn: false,
      },
      options: { appendIntent: "active-branch" },
    });
    const anchor = actor.snapshot(authority)!.transcript.anchors.find((row) => row.entryId === id);
    assert(anchor, "Missing appended anchor");
    return anchor;
  };
  const turn = async (id: string): Promise<TranscriptTurnBoundary> => ({
    admission: { ...(await message(`${id}-user`, "user", id)), logicalTurnId: id, role: "user" },
    terminal: await message(`${id}-assistant`, "assistant", `${id} reply`),
  });
  return { owner, actor, storage, binding, scope, message, turn, mutate };
}

type Scope = Omit<Awaited<ReturnType<typeof fixture>>["scope"], "sessionActor">;
type Binding = Awaited<ReturnType<typeof fixture>>["binding"];

function outbox(scope: Scope, sessionActor?: Binding) {
  return openContextEngineTurnOutboxWorkerStore({
    agentId: scope.agentId,
    path: scope.storePath,
    sessionKey: scope.sessionKey,
    sessionId: scope.sessionId,
    sessionActor,
  });
}

async function trajectorySink(scope: Scope, sessionActor?: Binding) {
  const sink = await createSqliteTrajectoryRuntimeSink({
    env: scope.env,
    sessionId: scope.sessionId,
    sessionKey: scope.sessionKey,
    sessionTarget: scope,
    sessionActor,
    maxRuntimeFileBytes: 1000,
  });
  assert(sink, "Expected memory trajectory sink");
  return sink;
}

async function publicationFails(scope: Scope, operation: () => Promise<unknown>) {
  const stop = failSessionActorMemoryPublication(scope.sessionKey);
  try {
    await expect(operation()).rejects.toMatchObject({ name: "SessionActorStorageCommittedError" });
  } finally {
    stop();
  }
}

function contextEngine(commitTurn: ContextEngine["commitTurn"]): ContextEngine {
  return {
    info: { id: "test", name: "test" },
    ingest: async () => ({ ingested: true }),
    assemble: async ({ messages }) => ({ messages, estimatedTokens: 0 }),
    compact: async () => ({ ok: true, compacted: false }),
    commitTurn,
  };
}

function trajectory(sessionId: string, text: string, seq: number): TrajectoryEvent {
  return {
    traceSchema: "openclaw-trajectory",
    schemaVersion: 1,
    traceId: "trace",
    source: "runtime",
    type: "test",
    ts: new Date().toISOString(),
    seq,
    sessionId,
    runId: `run-${seq}`,
    data: { text },
  };
}

async function incognitoScope(stateDir: string, sessionId: string) {
  const target = {
    agentId: "main",
    env: { OPENCLAW_STATE_DIR: `/synthetic/${stateDir}` },
    sessionKey: `agent:main:dashboard:incognito-${sessionId}`,
    sessionId,
  };
  const scope = { ...target, storePath: resolveIncognitoOpenClawAgentSqlitePath(target) };
  await upsertSessionEntryCore(scope, { sessionId, updatedAt: 1, incognito: true });
  return scope;
}

describe("memory session side-data consumers", () => {
  it("reports a committed message-tool outcome publication failure after one write", async () => {
    const { scope, actor } = await fixture();
    const sequence = actor.snapshot(authority)!.version.sequence;
    const stop = failSessionActorMemoryPublication(scope.sessionKey);
    try {
      await expect(
        recordMessageToolRunOutcome({
          ...scope,
          runId: "run",
          provider: "test",
          model: "test",
          outcome: "mute",
          runStatus: "completed",
          occurredAt: 1,
        }),
      ).rejects.toMatchObject({ name: "SessionActorStorageCommittedError" });
    } finally {
      stop();
    }
    expect(actor.snapshot(authority)!.version.sequence).toBe(sequence + 1);
  });

  it("reports an outbox publication failure while preserving the accepted turn", async () => {
    const { scope, binding, turn } = await fixture();
    const boundary = await turn("accepted");
    const store = outbox(scope, binding);
    await publicationFails(scope, () => store.acceptIntent({ ...filter, boundary }));
    await store.publishClosedTurn({ ...filter, boundary, ...publishLimits });
    expect(await store.readNextPending({ ...filter, sessionId: scope.sessionId })).toMatchObject({
      advancement_key: "accepted",
    });
  });

  it("does not append a committed trajectory batch again after publication fails", async () => {
    const { scope, binding } = await fixture();
    const sink = await trajectorySink(scope, binding);
    const event = trajectory(scope.sessionId, "saved", 1);
    sink.write(event, JSON.stringify(event));
    await publicationFails(scope, () => sink.flush());
    expect(await loadSqliteTrajectoryRuntimeEvents(scope)).toEqual([event]);
    await sink.flush();
    expect(await loadSqliteTrajectoryRuntimeEvents(scope)).toEqual([event]);
  });

  it("stamps incognito display seqs only while every visible row is a message", async () => {
    const scope = await incognitoScope("phase-e-display-seq", "display-seq");
    const first = await appendTranscriptMessage(scope, {
      message: { role: "user", content: "first" },
      now: 1,
    });
    const second = await appendTranscriptMessage(scope, {
      message: { role: "assistant", content: "second" },
      now: 2,
    });
    expect([first?.anchor?.displaySeq, second?.anchor?.displaySeq]).toEqual([1, 2]);
    await appendTranscriptEvent(scope, {
      type: "compaction",
      id: "display-seq-compaction",
      parentId: second?.messageId ?? null,
      summary: "summary",
      firstKeptEntryId: first?.messageId,
      tokensBefore: 1,
    });
    const after = await appendTranscriptMessage(scope, {
      message: { role: "user", content: "after compaction" },
      now: 3,
    });
    expect(after?.anchor).toMatchObject({ activeMessagePosition: 2 });
    expect(after?.anchor).not.toHaveProperty("displaySeq");
  });

  it("routes unbound production side data through the current memory owner without recreating closed sessions", async () => {
    const scope = await incognitoScope("phase-e-side-data", "unbound-side-data");
    const outcome = {
      ...scope,
      runId: "user",
      provider: "test",
      model: "test",
      outcome: "mute" as const,
      runStatus: "completed" as const,
      occurredAt: 1,
    };
    await recordMessageToolRunOutcome(outcome);
    const appended = await appendTranscriptMessage(scope, {
      message: { role: "user", content: "unbound turn" },
      now: 1,
    });
    assert(appended?.anchor, "Expected production transcript anchor");
    expect(appended.anchor.displaySeq).toBe(appended.anchor.activeMessagePosition + 1);
    const boundary: TranscriptTurnBoundary = {
      admission: { ...appended.anchor, logicalTurnId: "unbound-turn", role: "user" },
      terminal: appended.anchor,
    };
    const store = outbox(scope);
    await store.acceptIntent({ ...filter, boundary });
    expect(await store.publishClosedTurn({ ...filter, boundary, ...publishLimits })).toBe("ok");
    expect(await store.readNextPending({ ...filter, sessionId: scope.sessionId })).toMatchObject({
      advancement_key: "unbound-turn",
    });
    await store.complete("unbound-turn");
    const event = trajectory(scope.sessionId, "unbound", 0);
    const sink = await trajectorySink(scope);
    sink.write(event, JSON.stringify(event));
    await sink.flush();
    expect(await loadSqliteTrajectoryRuntimeEvents(scope)).toEqual([event]);
    expect(loadSqliteTrajectoryRuntimeEventRowsSync(scope)).toEqual([{ event, seq: 0 }]);
    memorySessionActorOwners.closeSession(
      { agentId: scope.agentId, path: scope.storePath },
      scope.sessionKey,
    );
    await expect(recordMessageToolRunOutcome(outcome)).rejects.toThrow("incognito");
    expect(await loadSqliteTrajectoryRuntimeEvents(scope)).toEqual([]);
    expect(loadSqliteTrajectoryRuntimeEventRowsSync(scope)).toEqual([]);
    expect(
      memorySessionActorOwners
        .read({ agentId: scope.agentId, path: scope.storePath })
        ?.readSession(scope.sessionKey, authority),
    ).toBeUndefined();
  });

  it("recovers ordered accepted turns and allows plugin callbacks to await the same actor", async () => {
    const { scope, actor, storage, binding, turn } = await fixture();
    const store = outbox(scope, binding);
    const abandoned = await turn("abandoned");
    await store.enqueueIntent({ ...filter, admission: abandoned.admission });
    expect(await store.listPendingSessions({ ...filter, limit: 16 })).toEqual([]);
    expect(await store.prepareRun({ ...filter, sessionId: scope.sessionId })).toMatchObject({
      pending: false,
      admitted: false,
      warnings: [expect.stringContaining("discarded unaccepted")],
    });
    const first = await turn("first");
    const second = await turn("second");
    for (const boundary of [first, second]) {
      await store.enqueueIntent({ ...filter, admission: boundary.admission });
      await store.acceptIntent({ ...filter, boundary });
    }
    await store.publishClosedTurn({ ...filter, boundary: second, ...publishLimits });
    expect(await store.listPendingSessions({ ...filter, limit: 16 })).toEqual([]);
    expect(await store.prepareRun({ ...filter, sessionId: scope.sessionId })).toMatchObject({
      pending: true,
      admitted: false,
    });
    expect(await store.listPendingSessions({ ...filter, limit: 16 })).toEqual([scope.sessionId]);
    const calls: string[] = [];
    const engine = contextEngine(async (input) => {
      calls.push(input.advancementKey);
      expect(input.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
      await storage.read({ type: "session.history.stats", input: {} }, authority);
      if (calls.length === 1) {
        throw new Error("retry plugin");
      }
      return { status: "committed" };
    });
    const warn = vi.fn();
    expect(await drainContextEngineTurnOutbox({ store, engine, engineId: "test", warn })).toEqual({
      pending: true,
    });
    expect(calls).toEqual(["first"]);
    expect(await drainContextEngineTurnOutbox({ store, engine, engineId: "test", warn })).toEqual({
      pending: false,
    });
    expect(calls).toEqual(["first", "first", "second"]);
    actor.assertReadable();
    const blocked = await turn("blocked");
    await store.acceptIntent({ ...filter, boundary: blocked });
    expect(
      await store.publishClosedTurn({
        ...filter,
        boundary: blocked,
        maxEvents: 1,
        maxBytes: 100_000,
      }),
    ).toBe("too-large");
    expect(await store.hasPending(filter)).toBe(false);
  });

  it("keeps trajectory appends bounded and applies global retention without a sweep handshake", async () => {
    const first = await fixture();
    const second = await fixture("two", first.owner);
    const initial = trajectory(first.scope.sessionId, "old", 1);
    const sink = await trajectorySink(first.scope, first.binding);
    sink.write({ ...initial, data: { text: "unbounded source" } }, JSON.stringify(initial));
    await sink.flush();
    const read = await loadSqliteTrajectoryRuntimeEvents(first.scope);
    expect(read).toEqual([initial]);
    read[0]!.data = { text: "mutated" };
    expect(await loadSqliteTrajectoryRuntimeEvents(first.scope)).toEqual([initial]);
    await expect(
      loadSqliteTrajectoryRuntimeEvents({ ...first.scope, maxEventCount: 0 }),
    ).rejects.toThrow("too many events");
    await expect(
      loadSqliteTrajectoryRuntimeEvents({ ...first.scope, maxEventBytes: 1 }),
    ).rejects.toThrow("too large");
    const newer = trajectory(first.scope.sessionId, "same-session", 2);
    sink.write(newer, JSON.stringify(newer));
    await sink.flush();
    expect(loadSqliteTrajectoryRuntimeEventRowsSync({ ...first.scope, afterSeq: 0 })).toEqual([
      { event: newer, seq: 1 },
    ]);
    expect(
      loadSqliteTrajectoryRuntimeEventRowsSync({
        ...first.scope,
        tailEvents: 1,
        maxEventBytes: 1,
        maxEventCount: 0,
      }),
    ).toEqual([{ event: newer, seq: 1 }]);
    const cfg = { session: { maintenance: { trajectoryMaxBytes: 1 } } };
    await runWithSessionActorStorage(second.binding, async () => {
      const recorder = await createTrajectoryRuntimeRecorder({
        cfg,
        env,
        sessionId: second.scope.sessionId,
        sessionKey: second.scope.sessionKey,
        sessionTarget: second.scope,
      });
      assert(recorder, "Expected memory trajectory recorder");
      recorder.recordEvent("current");
      await recorder.flush();
    });
    expect(await loadSqliteTrajectoryRuntimeEvents(first.scope)).toEqual([]);
    expect(await loadSqliteTrajectoryRuntimeEvents(second.scope)).toMatchObject([
      { type: "current" },
    ]);
    const oversized = trajectory(first.scope.sessionId, "x".repeat(2000), 3);
    sink.write(oversized, JSON.stringify(oversized));
    await sink.flush();
    expect(await loadSqliteTrajectoryRuntimeEvents(first.scope)).toEqual([]);
  });

  it("acknowledges an already handed-off turn while its actor handle releases", async () => {
    const { scope, actor, owner, binding, turn } = await fixture();
    const boundary = await turn("closing");
    const store = openContextEngineTurnOutboxWorkerStore({
      ...location,
      sessionKey: scope.sessionKey,
      sessionActor: binding,
    });
    await store.acceptIntent({ ...filter, boundary });
    await store.publishClosedTurn({ ...filter, boundary, maxEvents: 10, maxBytes: 100_000 });
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const engine = contextEngine(async () => {
      entered.resolve();
      await finish.promise;
      return { status: "committed" };
    });
    const drain = drainContextEngineTurnOutbox({ store, engine, engineId: "test", warn() {} });
    await entered.promise;
    const released = actor.release();
    finish.resolve();
    await expect(drain).rejects.toThrow("released");
    await released;
    const next = await owner.acquire(actor.target, actorAuthority);
    expect(
      await next.storage!.read({ type: "session.outbox.hasPending", input: filter }, authority),
    ).toBe(false);
  });
});

it("bounds message-tool outcome rows by occurrence time and insertion order", () => {
  const sessionKey = "agent:main:dashboard:incognito-outcome-limit";
  const state = createSessionActorMemoryState({
    sessionKey,
    database: { kind: "memory", handle: "memory", incarnation: "one" },
  });
  const row = {
    run_id: "old",
    session_key: sessionKey,
    agent_id: "main",
    provider: "test",
    model: "test",
    outcome: "mute",
    run_status: "completed",
    occurred_at: 1,
  };
  state.messageToolOutcomes = Array.from({ length: 10_000 }, (_, index) => ({
    ...row,
    id: index + 1,
  }));
  const conversations = createSessionActorMemoryConversations();
  const context: SessionActorMemoryStorageContext = {
    ...location,
    state,
    conversations,
    editConversations: () => conversations,
    get: () => state,
    *entries() {
      yield [sessionKey, state];
    },
    edit: () => state,
    remove() {},
    admit() {},
    validateSources() {
      return { conversationMatches: [] };
    },
  };
  mutateSessionActorMemorySideEffects(context, {
    type: "session.messageToolOutcome.record",
    input: { ...row, run_id: "new" },
  });
  expect(state.messageToolOutcomes).toHaveLength(10_000);
  expect(state.messageToolOutcomes[0]!.id).toBe(2);
  expect(state.messageToolOutcomes.at(-1)!.run_id).toBe("new");
});
