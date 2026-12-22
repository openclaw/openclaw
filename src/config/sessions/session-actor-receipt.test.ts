import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { serialize } from "node:v8";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { runRetentionNodeScript } from "../../../test/helpers/run-node-script.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import { captureSqliteWorkerCommitReceipt } from "../../infra/sqlite-worker-operation-settlement.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import { readTranscriptEventRows } from "./session-accessor.sqlite-read.js";
import {
  appendTranscriptEventInTransaction,
  appendTranscriptEventsInTransaction,
} from "./session-accessor.sqlite-transcript-store.js";
import type {
  SessionActorHotState,
  SessionActorPendingFinalDelivery,
} from "./session-actor-contract.js";
import {
  createSessionActorCommittedOutcome,
  projectSessionActorCommittedOutcome,
  restoreSessionActorCommittedOutcome,
  type SessionActorEntryReference,
} from "./session-actor-receipt.js";
import { createSessionActorReplica } from "./session-actor-replica.js";
import { withActor, type Fixture, type Mutation } from "./session-actor-worker.test-support.js";
import { addSessionMember } from "./session-sharing-store.native.js";
import { buildSessionTranscriptTurnExpectedState } from "./session-transcript-turn-state.js";

// mock-isolation: Count real receipt encodings separately from residency/transport work.
vi.mock("node:v8", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("node:v8") & { default: typeof import("node:v8") }
  >();
  const overrides = { serialize: vi.fn(actual.serialize) };
  return { ...actual, ...overrides, default: { ...actual.default, ...overrides } };
});

// mock-isolation: The fixture owns its database lifetime without background maintenance.
vi.mock("./session-accessor.sqlite-maintenance-kick.js", () => ({
  kickSessionEntryMaintenanceAfterWrite() {},
}));
// mock-isolation: The fixture controls archival rather than launching disk-budget maintenance.
vi.mock("./session-history-eviction.js", () => ({ kickSessionHistoryDiskBudgetMaintenance() {} }));

it("keeps one copy of equal prompt strings per committed SQLite worker checkpoint", async ({
  signal,
}) => {
  const result = await runRetentionNodeScript(
    {
      currentModuleUrl: import.meta.url,
      sourceWorkerName: "session-actor-receipt.retention.test-support",
      distWorkerPath: "config/sessions/session-actor-receipt.retention.test-support.js",
    },
    { cwd: fileURLToPath(new URL("../../../", import.meta.url)), signal },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
});

async function append(f: Fixture, eventJson: string, expected?: SessionActorHotState["version"]) {
  const command: Mutation = {
    type: "session.actor.appendTranscriptEvent",
    input: {
      target: f.target,
      sessionId: f.scope.sessionId,
      lifecycleRevision: null,
      commandId: "append",
      phaseId: "turn",
      expected,
      eventJson,
    },
  };
  await f.prepare(command);
  vi.mocked(serialize).mockClear();
  const outcome = f.mutate(command);
  assert(outcome.kind === "committed", "Expected transcript append commit");
  return { command, outcome };
}

function expectRetry(f: Fixture, command: Mutation) {
  expect(f.mutate(command)).toMatchObject({
    kind: "committed",
    receipt: { transcript: { appendedEvents: [] } },
  });
}

it("detaches read and committed metadata while retaining the actor's current facts", () =>
  withActor(async (f) => {
    const participant = { identity: { type: "agent" as const, id: "peer" }, promptedAt: 10 };
    f.participant(participant);
    addSessionMember(f.scope, { identityId: "viewer", addedBy: "owner", addedAt: 1 });
    f.restartActor();
    let before: SessionActorHotState;
    {
      using decode = vi.spyOn(JSON, "parse");
      before = f.read();
      expect(
        decode.mock.calls.filter(
          ([json]) => json.includes('"actor_id"') && json.includes('"contribution_count"'),
        ),
      ).toHaveLength(1);
    }
    const command: Mutation = {
      type: "session.actor.patch",
      input: {
        target: f.target,
        expected: before.version,
        commandId: "metadata-isolation",
        phaseId: "turn",
        reducers: [{ kind: "activity", updatedAt: 20 }],
      },
    };
    await f.prepare(command);
    const outcome = f.mutate(command);
    assert(outcome.kind === "committed");
    const current = f.read();
    for (const snapshot of [before, outcome.receipt.postimage]) {
      Object.assign(snapshot.target, { sessionKey: "caller edit" });
      Object.assign(snapshot.version, { sequence: -1 });
      snapshot.participants[0]!.identity.id = "caller edit";
      snapshot.members[0]!.identityId = "caller edit";
    }
    expect(f.read()).toEqual(current);
    f.participant({ ...participant, promptedAt: 30 });
    expect(f.read().participants[0]).toMatchObject({ contributionCount: 2, lastPromptedAt: 30 });
    expect(current.participants[0]).toMatchObject({ contributionCount: 1, lastPromptedAt: 10 });
  }));

it("publishes only newly committed events with exact stored UTF-8 sizes, including noncanonical JSON", () =>
  withActor(async (f) => {
    runSqliteImmediateTransactionSync(f.database.db, () => {
      appendTranscriptEventsInTransaction(f.database, f.scope, [
        {
          type: "session",
          id: f.scope.sessionId,
          version: 3,
          timestamp: "2026-01-01T00:00:00Z",
          cwd: "/synthetic",
        },
      ]);
    });
    const event = {
      type: "model_change",
      id: "model-change",
      parentId: null,
      timestamp: "2026-01-01T00:00:01Z",
      provider: "synthetic",
      modelId: "fixture-🦞",
    };
    const eventJson = JSON.stringify(event, null, 2);
    const { command, outcome: first } = await append(f, eventJson, f.read().version);
    expect(first.receipt.transcript.appendedEvents).toEqual([
      { rawSeq: 1, event, serializedBytes: Buffer.byteLength(eventJson) + 1 },
    ]);
    expect(readTranscriptEventRows(f.database, f.scope.sessionId).at(-1)?.eventJson).toBe(
      eventJson,
    );
    expectRetry(f, {
      ...command,
      input: {
        ...command.input,
        expected: first.receipt.afterVersion,
        commandId: "model-change-retry",
      },
    });
  }));

function hot(rawSeq: number, generation = "generation"): SessionActorHotState {
  return {
    target: {
      sessionKey: "agent:main:receipt",
      database: { kind: "memory", handle: "receipt", incarnation: "receipt" },
    },
    version: { epoch: "epoch", sequence: rawSeq },
    writeToken: String(rawSeq),
    dependencySessionIds: ["session"],
    entry: { sessionId: "session", updatedAt: 1 },
    hasBoard: false,
    participants: [],
    members: [],
    pendingInputs: [],
    completionKeys: [],
    transcript: {
      version: { rawSeq, generation, updatedAt: 1 },
      watermark: { maxSeq: rawSeq, generation },
      anchorsState: "resident",
      anchors: [],
      idempotency: [],
      modelContext: { kind: "resident", entries: [] },
    },
  };
}

it("detaches complete append deltas and omits unavailable, incomplete, or replaced histories", () => {
  const payload = {
    event: { id: "entry", message: { content: "committed" } },
    serializedBytes: 51,
  };
  const payloads = new Map([[2, payload]]);
  const create = (after: SessionActorHotState, supplied = payloads) =>
    createSessionActorCommittedOutcome({
      phase: "patch",
      command: { commandId: "patch", phaseId: "accounting" },
      before: hot(1),
      after,
      payloads: supplied,
      applied: { value: undefined, reducers: [] },
    });
  const complete = create(hot(2));
  const captured = captureSqliteWorkerCommitReceipt(complete);
  assert(captured.kind === "inline");
  payload.event.message.content = "changed after receipt";
  expect(captured.facts).toMatchObject({
    receipt: {
      transcript: {
        appendedEvents: [
          {
            rawSeq: 2,
            event: { id: "entry", message: { content: "committed" } },
            serializedBytes: 51,
          },
        ],
      },
    },
  });
  expect(create(hot(1)).receipt.transcript.appendedEvents).toEqual([]);
  expect(create(hot(2), new Map()).receipt.transcript.appendedEvents).toBeUndefined();
  expect(create(hot(3)).receipt.transcript.appendedEvents).toBeUndefined();
  expect(create(hot(2, "replacement")).receipt.transcript.appendedEvents).toBeUndefined();
  expect(create(hot(0)).receipt.transcript.appendedEvents).toBeUndefined();
});

it("captures a prepared append without cloning its message and restores the exact host body", () =>
  withActor(async (f) => {
    runSqliteImmediateTransactionSync(f.database.db, () =>
      appendTranscriptEventsInTransaction(f.database, f.scope, [
        {
          type: "session",
          id: f.scope.sessionId,
          version: 3,
          timestamp: "2026-01-01T00:00:00Z",
          cwd: "/synthetic",
        },
        {
          type: "message",
          id: "question",
          parentId: null,
          timestamp: "2026-01-01T00:00:00Z",
          message: { role: "user", content: "Run the tool", timestamp: 1 },
        },
      ]),
    );
    f.read();
    const text = "Synthetic prepared tool output ".repeat(2300);
    const message = {
      role: "toolResult",
      toolCallId: "prepared-tool",
      toolName: "synthetic",
      content: [{ type: "text", text }],
      isError: false,
      timestamp: 1,
    };
    const command: Mutation = {
      type: "session.actor.appendToolResult",
      input: {
        target: f.target,
        commandId: "prepared-tool-result",
        phaseId: "turn",
        reusePreparedAppendMessage: true,
        append: {
          kind: "message",
          input: { scope: f.scope, cwd: "/synthetic", messageJson: JSON.stringify(message) },
        },
      },
    };
    await f.prepare(command);
    using clones = vi.spyOn(globalThis, "structuredClone");
    const outcome = f.mutate(command, message);
    assert(outcome.kind === "committed");
    expect(
      clones.mock.calls.filter(
        ([value]) =>
          isRecord(value) &&
          value.type === "message" &&
          isRecord(value.message) &&
          value.message.toolCallId === message.toolCallId,
      ),
    ).toHaveLength(0);
    const event = outcome.receipt.transcript.appendedEvents?.[0]?.event;
    assert(isRecord(event));
    expect(event.message).toBe(message);
  }));

it("keeps append receipts independent of retained transcript length", async () => {
  const receiptBytes: number[] = [];
  for (const historyLength of [16, 256]) {
    await withActor(async (f) => {
      const history = Array.from({ length: historyLength }, (_, index) => ({
        type: "message",
        id: `history-${index}`,
        parentId: index ? `history-${index - 1}` : null,
        timestamp: "2026-01-01T00:00:00Z",
        message: { role: "user", content: "synthetic history", idempotencyKey: `input-${index}` },
      }));
      runSqliteImmediateTransactionSync(f.database.db, () =>
        appendTranscriptEventsInTransaction(f.database, f.scope, history),
      );
      const event = {
        type: "custom",
        customType: "synthetic-receipt",
        id: "new-event",
        parentId: `history-${historyLength - 1}`,
        timestamp: "2026-01-01T00:00:01Z",
        data: { content: "x".repeat(6 * 1024) },
      };
      const { command, outcome } = await append(f, JSON.stringify(event));
      const fullReceiptEncodings = vi
        .mocked(serialize)
        .mock.calls.filter(
          ([value]) =>
            value?.kind === "committed" && value.receipt?.kind === "session-actor-committed",
        );
      expect(fullReceiptEncodings).toHaveLength(1);
      const bytes = serialize(outcome).byteLength;
      receiptBytes.push(bytes);
      expect(bytes).toBeLessThan(16 * 1024);
      expect(outcome.receipt.postimage).toMatchObject({
        completionKeys: [],
        transcript: {
          anchorsState: "unavailable",
          anchors: [],
          idempotency: [],
          modelContext: { kind: "unavailable" },
        },
      });
      expect(outcome.receipt.transcript.appendedEvents).toEqual([
        {
          rawSeq: historyLength,
          event,
          serializedBytes: Buffer.byteLength(JSON.stringify(event)) + 1,
        },
      ]);
      expect(readTranscriptEventRows(f.database, f.scope.sessionId)).toHaveLength(
        historyLength + 1,
      );
      expectRetry(f, { ...command, input: { ...command.input, commandId: "retry" } });
      expect(readTranscriptEventRows(f.database, f.scope.sessionId)).toHaveLength(
        historyLength + 1,
      );
    });
  }
  expect(Math.max(...receiptBytes) - Math.min(...receiptBytes)).toBeLessThan(128);
});

it.each([16, 512])("encodes a required full reload once with %s resident events", async (count) => {
  await withActor(async (f) => {
    const history = Array.from({ length: count }, (_, index) => ({
      type: "custom",
      customType: "synthetic",
      id: `history-${index}`,
      parentId: index ? `history-${index - 1}` : null,
      timestamp: "2026-01-01T00:00:00Z",
      data: { text: "x".repeat(1024) },
    }));
    runSqliteImmediateTransactionSync(f.database.db, () =>
      appendTranscriptEventsInTransaction(f.database, f.scope, history),
    );
    const before = f.read();
    const event = { ...history[0]!, id: "appended", parentId: `history-${count - 1}` };
    vi.mocked(serialize).mockClear();
    const outcome = f.mutate({
      type: "session.actor.appendTranscriptEvent",
      input: {
        target: f.target,
        commandId: "reload",
        phaseId: "turn",
        entryReference: before.writeToken,
        append: {
          kind: "metadata",
          input: {
            scope: f.scope,
            event: JSON.stringify(event),
            options: {},
            view: { loadedVersion: { generation: null, rawSeq: null, updatedAt: null } },
          },
        },
      },
    });
    assert(outcome.kind === "committed");
    const appended = outcome.receipt.transcript.append;
    assert(appended?.kind === "metadata");
    expect(appended.value.reload).toMatchObject({
      ok: true,
      value: {
        kind: "full",
        snapshot: { events: [...history, event] },
      },
    });
    const reloadEncodings = vi
      .mocked(serialize)
      .mock.calls.filter(
        ([value]) =>
          value === appended.value ||
          value?.reload?.ok ||
          value?.receipt?.transcript?.append?.value?.reload?.ok,
      );
    expect(reloadEncodings).toHaveLength(1);
    expect(
      readTranscriptEventRows(f.database, f.scope.sessionId).map((row) => row.eventJson),
    ).toEqual([...history, event].map((row) => JSON.stringify(row)));
  });
});

it("commits an append when deep historical JSON cannot cross the reload transport", async () => {
  await withActor(async (f) => {
    const deepJson =
      '{"type":"custom","customType":"deep","id":"deep","parentId":null,"timestamp":"2026-01-01T00:00:00Z","data":' +
      "[".repeat(50_000) +
      "0" +
      "]".repeat(50_000) +
      "}";
    expect(() => serialize(JSON.parse(deepJson))).toThrow(RangeError);
    const history = Array.from({ length: 513 }, (_, index) => ({
      type: "custom",
      customType: "synthetic",
      id: `tail-${index}`,
      parentId: index ? `tail-${index - 1}` : "deep",
      timestamp: "2026-01-01T00:00:00Z",
    }));
    runSqliteImmediateTransactionSync(f.database.db, () => {
      appendTranscriptEventInTransaction(f.database, f.scope, JSON.parse(deepJson), {
        eventJson: deepJson,
        scheduleProjectionReconcile: false,
      });
      appendTranscriptEventsInTransaction(f.database, f.scope, history, {
        scheduleProjectionReconcile: false,
      });
    });
    const before = f.read();
    const event = { ...history[0]!, id: "appended", parentId: "tail-512" };
    const outcome = f.mutate({
      type: "session.actor.appendTranscriptEvent",
      input: {
        target: f.target,
        commandId: "deep-reload",
        phaseId: "turn",
        entryReference: before.writeToken,
        append: {
          kind: "metadata",
          input: {
            scope: f.scope,
            event: JSON.stringify(event),
            options: {},
            view: { loadedVersion: { generation: null, rawSeq: null, updatedAt: null } },
          },
        },
      },
    });
    assert(outcome.kind === "committed");
    const appended = outcome.receipt.transcript.append;
    assert(appended?.kind === "metadata");
    expect(appended.value.reload).toMatchObject({
      ok: false,
      error: {
        nodes: [expect.objectContaining({ name: "RangeError" })],
      },
    });
    const stored = readTranscriptEventRows(f.database, f.scope.sessionId);
    expect(stored).toHaveLength(515);
    expect(stored[0]?.eventJson).toBe(deepJson);
    expect(stored.at(-1)?.eventJson).toBe(JSON.stringify(event));
    expect(f.read().transcript.version.rawSeq).toBe(514);
  });
});

it.each([false, true])(
  "restores the complete receipt from its admitted preimage (delta=%s)",
  (changed) => {
    const before = hot(1);
    before.entry = { sessionId: "session", updatedAt: 1, label: "removed", inputTokens: 3 };
    const entry = changed
      ? { sessionId: "session", updatedAt: 2, inputTokens: 3, outputTokens: 4 }
      : before.entry;
    const outcome = createSessionActorCommittedOutcome({
      phase: changed ? "patch" : "appendTranscriptEvent",
      command: { commandId: "append", phaseId: "turn" },
      before,
      after: { ...hot(2), target: before.target, entry },
      applied: { value: { projectionNeedsReconcile: false }, reducers: [] },
    });
    const wire = structuredClone(projectSessionActorCommittedOutcome(outcome, before));
    expect(() => restoreSessionActorCommittedOutcome(wire, undefined)).toThrow(
      "Session actor receipt entry reference is unavailable",
    );
    const restored = restoreSessionActorCommittedOutcome(wire, before);
    expect(restored).toStrictEqual(outcome);
    expect(restored.receipt.postimage.target).toBe(before.target);
    expect(before.entry).toMatchObject({ label: "removed", updatedAt: 1 });
  },
);

it.each(["append", "tool", "patch", "adopt"] as const)(
  "bounds receipts against the resident or admitted preimage of a %s command",
  (phase) =>
    withActor(async (f) => {
      f.participant({ identity: { type: "agent", id: "peer" }, promptedAt: 1 });
      const prompt = "synthetic instructions ".repeat(12000);
      f.writeEntry({ ...f.nativeEntry()!, skillsSnapshot: { prompt, skills: [] } });
      assert(f.target.database.kind === "file");
      const handle = createSessionActorReplica({
        target: { ...f.target, database: f.target.database },
        lifetime: { assertCurrent() {}, assertReadable() {} },
        currentGeneration: () => readOpenClawAgentDatabaseIdentity(f.database).incarnation,
      });
      using replica = { ...handle, [Symbol.dispose]: () => handle.close() };
      for (const mode of ["matching", "stale", "changed", "entry-only"] as const) {
        const before = f.read();
        let reference: SessionActorEntryReference | undefined = before;
        if (mode === "entry-only") {
          expect(replica.beginRead()(before)).toBe(true);
          f.writeEntry({ ...before.entry!, label: "published entry without actor snapshot" });
          reference = replica.beginCommand().preimage;
        }
        const updatedAt = mode === "changed" ? 20 : before.entry!.updatedAt;
        const input = {
          target: f.target,
          sessionId: f.scope.sessionId,
          expectedState: buildSessionTranscriptTurnExpectedState(before.entry!),
          lifecycle: {},
          commandId: `resident-${phase}-${mode}`,
          phaseId: "turn",
          entryReference: mode === "stale" ? "stale-token" : reference?.writeToken,
          reducers: [{ kind: "activity" as const, updatedAt }],
        };
        const selected: Mutation =
          phase === "patch" || phase === "adopt"
            ? { type: phase === "patch" ? "session.actor.patch" : "session.actor.adoptRun", input }
            : phase === "tool"
              ? {
                  type: "session.actor.appendToolResult",
                  input: {
                    ...input,
                    append: {
                      kind: "message",
                      input: {
                        scope: f.scope,
                        cwd: "/synthetic",
                        messageJson: JSON.stringify({
                          role: "toolResult",
                          toolCallId: `tool-${mode}`,
                          toolName: "synthetic",
                          content: [{ type: "text", text: "x".repeat(1024) }],
                          isError: false,
                          timestamp: 1,
                        }),
                      },
                    },
                  },
                }
              : {
                  type: "session.actor.appendTranscriptEvent",
                  input: {
                    ...input,
                    lifecycleRevision: null,
                    eventJson: JSON.stringify({
                      type: "custom",
                      customType: "synthetic-receipt",
                      id: `new-event-${mode}`,
                      parentId: null,
                      data: { content: "x".repeat(6 * 1024) },
                    }),
                  },
                };
        while (f.receipt() !== undefined) {}
        await f.prepare(selected);
        const outcome = f.mutate(selected);
        let native: unknown;
        while ((native = f.receipt()) !== undefined) {
          if (isRecord(native) && native.kind === "native-commit" && isRecord(native.committed)) {
            expect(serialize(native.committed.facts).byteLength).toBeLessThan(16 * 1024);
          }
        }
        assert(outcome.kind === "committed");
        if (mode !== "stale") {
          expect(serialize(outcome).byteLength).toBeLessThan(16 * 1024);
          const restored = restoreSessionActorCommittedOutcome(outcome, reference);
          expect(restored.receipt.postimage).toEqual(f.read());
          expect(restored.receipt.postimage.entry?.skillsSnapshot).toBe(
            reference?.entry?.skillsSnapshot,
          );
        } else {
          expect(outcome.receipt.postimage).toEqual(f.read());
          outcome.receipt.postimage.entry!.skillsSnapshot!.prompt = "caller edit";
        }
        expect(before.entry?.skillsSnapshot?.prompt).toBe(prompt);
        expect(f.read().entry?.skillsSnapshot?.prompt).toBe(prompt);
        expect(f.nativeEntry()?.skillsSnapshot?.prompt).toBe(prompt);
        expect(f.nativeEntry()?.updatedAt).toBe(updatedAt);
      }
    }),
);

it.each(["acceptInput", "adoptRun", "appendToolResult", "completeTurn"] as const)(
  "preserves immutable entry fields through a native %s turn receipt",
  (phase) =>
    withActor(async (f) => {
      const delivery: SessionActorPendingFinalDelivery = {
        kind: "replayable",
        text: "original response",
        createdAt: 1,
        intentId: "original-intent",
        deliveries: [{ id: "original-payload", state: "prepared" }],
      };
      f.writeEntry({
        ...f.nativeEntry()!,
        skillsSnapshot: { prompt: "retained instructions", skills: [] },
        toolOverrides: { mcpToolsDeny: { synthetic: ["unchanged-tool"] } },
        pendingFinalDelivery: delivery,
      });
      assert(f.target.database.kind === "file");
      const handle = createSessionActorReplica({
        target: { ...f.target, database: f.target.database },
        lifetime: { assertCurrent() {}, assertReadable() {} },
        currentGeneration: () => readOpenClawAgentDatabaseIdentity(f.database).incarnation,
      });
      using replica = { ...handle, [Symbol.dispose]: () => handle.close() };
      expect(replica.beginRead()(f.read())).toBe(true);
      for (const replaceDelivery of [false, true]) {
        const pending = replica.beginCommand();
        const reference = pending.preimage;
        assert(reference?.entry);
        assert(reference.entry.pendingFinalDelivery?.kind === "replayable");
        expect(Object.isFrozen(reference.entry.skillsSnapshot)).toBe(true);
        expect(Object.isFrozen(reference.entry.pendingFinalDelivery?.deliveries)).toBe(true);
        const replacement = { ...delivery, text: "replacement response" };
        const expectedState = buildSessionTranscriptTurnExpectedState(reference.entry);
        const updatedAt = replaceDelivery ? 30 : 20;
        using clock = vi.spyOn(Date, "now");
        clock.mockReturnValue(updatedAt);
        const input = {
          target: f.target,
          commandId: `${phase}-${updatedAt}`,
          phaseId: "turn",
          entryReference: reference.writeToken,
          reducers: [{ kind: "activity" as const, updatedAt }],
          turn: {
            agentId: "main",
            sessionKey: f.target.sessionKey,
            options: {
              expectedSessionId: f.scope.sessionId,
              expectedSessionState: expectedState,
              sessionLifecyclePatch: replaceDelivery
                ? { pendingFinalDelivery: replacement }
                : undefined,
              sessionFile: "synthetic.jsonl",
              messages: [
                {
                  eventId: `${phase}-${updatedAt}`,
                  message: { role: "assistant", content: `response ${updatedAt}` },
                },
              ],
            },
          },
        };
        const command: Mutation =
          phase === "acceptInput"
            ? {
                type: "session.actor.acceptInput",
                input: { ...input, expectedState, lifecycle: {} },
              }
            : phase === "adoptRun"
              ? {
                  type: "session.actor.adoptRun",
                  input: { ...input, sessionId: f.scope.sessionId, expectedState, lifecycle: {} },
                }
              : { type: `session.actor.${phase}`, input };
        await f.prepare(command);
        const outcome = f.mutate(command);
        assert(outcome.kind === "committed");
        const metadata = (outcome.receipt.entryMetadata ?? []).flatMap((receipt) => {
          const fact = receipt.facts.get(f.target.sessionKey);
          return fact?.kind === "postimage"
            ? [{ value: fact.value, serialized: JSON.stringify(fact.value.entry) }]
            : [];
        });
        expect(metadata.length).toBeGreaterThan(0);
        const restored = restoreSessionActorCommittedOutcome(outcome, reference);
        const entry = restored.receipt.postimage.entry;
        assert(entry);
        assert(entry.pendingFinalDelivery?.kind === "replayable");
        expect(entry.updatedAt).toBe(updatedAt);
        expect.soft(entry.skillsSnapshot).toBe(reference.entry.skillsSnapshot);
        for (const { value, serialized } of metadata) {
          expect(JSON.stringify(value.entry)).toBe(serialized);
          expect(value.entry).not.toHaveProperty("skillsSnapshot");
          expect(value.fullEntry).toBe(entry);
          expect.soft(value.entry.toolOverrides).toBe(entry.toolOverrides);
          expect.soft(value.entry.pendingFinalDelivery).toBe(entry.pendingFinalDelivery);
        }
        if (replaceDelivery) {
          expect(entry.pendingFinalDelivery).toEqual(replacement);
          expect(reference.entry.pendingFinalDelivery?.text).toBe(delivery.text);
        } else {
          expect.soft(entry.pendingFinalDelivery).toBe(reference.entry.pendingFinalDelivery);
        }
        const value = restored.value;
        const turn =
          value && "kind" in value && value.kind === "session-turn"
            ? value
            : value && "turn" in value
              ? value.turn
              : undefined;
        assert(turn?.result.sessionEntry?.skillsSnapshot);
        assert(turn.result.sessionEntry.pendingFinalDelivery?.kind === "replayable");
        expect(turn.result.appendedMessages).toMatchObject([{ appended: true }]);
        expect(turn.result.sessionEntry).toEqual(entry);
        expect(pending.settle(restored)).toBe(true);
        turn.result.sessionEntry.skillsSnapshot.prompt = "caller edit";
        turn.result.sessionEntry.pendingFinalDelivery!.text = "caller delivery edit";
        expect(entry.skillsSnapshot?.prompt).toBe("retained instructions");
        expect(entry.pendingFinalDelivery?.text).toBe(
          replaceDelivery ? replacement.text : delivery.text,
        );
        expect(f.nativeEntry()).toEqual(entry);
      }
    }),
);

it("omits unchanged SQLite hot-state postimage arrays and sends updated arrays when they change", () => {
  const base = hot(1);
  const pendingInputs = Array.from({ length: 500 }, (_, i) => ({
    accepted_at: 1_700_000_000_000 + i,
    consumed_event_id: null,
    end_cause: null,
    idempotency_key: `pending-key-${i}-${"x".repeat(32)}`,
    input_id: `input-${i}`,
    lifecycle_generation: "gen-1",
    request_hash: `hash-${i}-${"y".repeat(32)}`,
    run_id: `run-${i}`,
    seq: i + 1,
    session_id: "session-hot-delta",
    session_key: "agent:main:session-hot-delta",
    state: "accepted" as const,
  }));
  const before = {
    ...base,
    dependencySessionIds: ["dep-1", "dep-2"],
    pendingInputs,
  };
  const afterUnchanged = {
    ...before,
    version: { epoch: "epoch-1", sequence: 2 },
    writeToken: "token-2",
  };
  const appendOutcome = createSessionActorCommittedOutcome({
    phase: "appendTranscriptEvent",
    command: { commandId: "append-500", phaseId: "turn" },
    before,
    after: afterUnchanged,
    applied: { value: { projectionNeedsReconcile: false }, reducers: [] },
  });
  const fullBytes = serialize(
    projectSessionActorCommittedOutcome(appendOutcome, before),
  ).byteLength;
  const deltaWire = projectSessionActorCommittedOutcome(appendOutcome, before, undefined, true);
  const deltaBytes = serialize(deltaWire).byteLength;
  expect(deltaBytes).toBeLessThan(Math.floor(fullBytes * 0.05));
  expect(deltaWire.receipt.postimage.pendingInputs).toBeUndefined();
  expect(deltaWire.receipt.postimage.dependencySessionIds).toBeUndefined();
  expect(deltaWire.receipt.postimage.participants).toBeUndefined();
  expect(deltaWire.receipt.postimage.members).toBeUndefined();
  expect(restoreSessionActorCommittedOutcome(structuredClone(deltaWire), before)).toStrictEqual(
    appendOutcome,
  );
  expect(() =>
    restoreSessionActorCommittedOutcome(structuredClone(deltaWire), {
      target: before.target,
      entry: before.entry,
      writeToken: before.writeToken,
    }),
  ).toThrow("Session actor receipt hot state reference is unavailable");

  const updatedPendingInputs = pendingInputs.slice(0, 1);
  const afterChanged = {
    ...before,
    version: { epoch: "epoch-1", sequence: 3 },
    writeToken: "token-3",
    pendingInputs: updatedPendingInputs,
  };
  const changedOutcome = createSessionActorCommittedOutcome({
    phase: "appendTranscriptEvent",
    command: { commandId: "changed-501", phaseId: "turn" },
    before,
    after: afterChanged,
    applied: { value: { projectionNeedsReconcile: false }, reducers: [] },
  });
  const changedWire = projectSessionActorCommittedOutcome(changedOutcome, before, undefined, true);
  expect(changedWire.receipt.postimage.pendingInputs).toEqual(updatedPendingInputs);
  expect(changedWire.receipt.postimage.dependencySessionIds).toBeUndefined();
  expect(restoreSessionActorCommittedOutcome(structuredClone(changedWire), before)).toStrictEqual(
    changedOutcome,
  );
});
