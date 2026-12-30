/**
 * Fanout error isolation.
 *
 * If one delegate in a fanout batch errors mid-dispatch, sibling delegates
 * are NOT aborted. The parent (dispatch loop) collects partial results:
 * dispatched count + rejected count + per-delegate custody status
 * (succeeded / failed). Each delegate is spawned independently via
 * `spawnSubagentDirect` and a single failure does NOT short-circuit the loop.
 *
 * This test extends the existing coverage in delegate-dispatch.test.ts
 * ("marks rejected/thrown delegates failed without aborting later delegates")
 * to the targeted fanout shape: each delegate targets a DIFFERENT session via
 * `targetSessionKey`, and a mid-batch failure does not affect siblings.
 *
 * subagent-spawn, system-events, and the subsystem logger are stubbed;
 * continuation custody is the real store, so per-delegate record state is
 * observed directly.
 */
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Mock infrastructure — self-contained so this file survives independent
// refactors of delegate-dispatch.test.ts.
// ---------------------------------------------------------------------------

const enqueueSystemEventMock = vi.fn();
const loggerRecords: Array<{ level: string; message: string }> = [];
const spawnSubagentDirectMock = vi.fn();

// mock-isolation: Spawn requests are recorded without starting real subagent runs.
vi.mock("../../agents/subagents/spawn/subagent-spawn.js", () => ({
  spawnSubagentDirect: (...args: unknown[]) => spawnSubagentDirectMock(...args),
}));

// mock-isolation: System events are captured instead of entering the process-wide event queue.
vi.mock("../../infra/system-events.js", () => ({
  enqueueSystemEventRaw: (text: string, options: unknown) => enqueueSystemEventMock(text, options),
}));

vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const record =
    (level: string) =>
    (message: string): void => {
      loggerRecords.push({ level, message });
    };
  const logger = {
    subsystem: "test",
    isEnabled: () => true,
    trace: record("trace"),
    debug: record("debug"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
    fatal: record("fatal"),
    raw: record("raw"),
    child: () => logger,
  };
  return {
    ...(await importOriginal<typeof import("../../logging/subsystem.js")>()),
    createSubsystemLogger: () => logger,
  };
});

const mainThreadOwnerRead = vi.hoisted(() => ({ refuse: false }));
const authorityCapture = vi.hoisted(() => ({ refuse: false }));
const scheduleSessionDeliveryMock = vi.hoisted(() => vi.fn());

// mock-isolation: Delivery timers are recorded without arming the process-wide scheduler.
vi.mock("../../infra/session-delivery-queue-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/session-delivery-queue-runtime.js")>()),
  scheduleSessionDelivery: scheduleSessionDeliveryMock,
}));

vi.mock("../../config/sessions/session-accessor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/sessions/session-accessor.js")>();
  return {
    ...actual,
    loadSessionEntry: (...args: Parameters<typeof actual.loadSessionEntry>) => {
      if (mainThreadOwnerRead.refuse) {
        throw new Error("PostgreSQL connections must run in a worker");
      }
      return actual.loadSessionEntry(...args);
    },
    captureSessionRecipientAuthority: async (
      ...args: Parameters<typeof actual.captureSessionRecipientAuthority>
    ) => {
      if (authorityCapture.refuse) {
        throw new Error("session authority read failed");
      }
      return await actual.captureSessionRecipientAuthority(...args);
    },
  };
});

const workerOwnerRead = vi.hoisted(() => ({ failures: 0 }));

vi.mock("../../config/sessions/session-entry-read-runtime.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../config/sessions/session-entry-read-runtime.js")>();
  return {
    ...actual,
    readSessionEntryWithOwnerAbsenceInWorker: async (
      ...args: Parameters<typeof actual.readSessionEntryWithOwnerAbsenceInWorker>
    ) => {
      if (workerOwnerRead.failures > 0) {
        workerOwnerRead.failures -= 1;
        throw new Error("session worker read failed");
      }
      return await actual.readSessionEntryWithOwnerAbsenceInWorker(...args);
    },
  };
});

// Registering the claim still reads the owner session on the calling thread, so
// the refusal covers every other read in the dispatch.
vi.mock("./delegate-spawn-authority.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./delegate-spawn-authority.js")>();
  return {
    ...actual,
    registerContinuationDelegateDispatchClaim: (
      ...args: Parameters<typeof actual.registerContinuationDelegateDispatchClaim>
    ) => {
      const { refuse } = mainThreadOwnerRead;
      mainThreadOwnerRead.refuse = false;
      try {
        return actual.registerContinuationDelegateDispatchClaim(...args);
      } finally {
        mainThreadOwnerRead.refuse = refuse;
      }
    },
  };
});

import { clearRuntimeConfigSnapshot } from "../../config/config.js";
import {
  assignSessionOwner,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { resetContinuationTracer } from "../../infra/continuation-tracer.js";
import { loadPendingSessionDeliveries } from "../../infra/session-delivery-queue-storage.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import {
  listCustodyRecordsForTest,
  readCustodyRecordForTest,
  useContinuationCustodyTestState,
} from "./custody/custody.test-support.js";
import { CONTINUATION_SPAWN_INTERRUPTED_NOTICE_TAG } from "./custody/spawn-interrupted-notice.js";
import { dispatchToolDelegates, resetDelegateDispatchHedgesForTests } from "./delegate-dispatch.js";
import { enqueuePendingDelegate } from "./delegate-store.js";
import { captureContinuationQueueContext } from "./queue-context.js";
import { resetContinuationStateForTests } from "./state.js";

useContinuationCustodyTestState();

// Dispatch revalidates the owner session before claiming a delegate, so tests
// that reach the spawn path seed the owner row in the isolated session store
// (mirrors delegate-dispatch-post-compaction.test.ts).
async function seedOwnerSession(sessionKey: string): Promise<void> {
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId: `session:${sessionKey}`,
      lifecycleRevision: `lifecycle:${sessionKey}`,
      updatedAt: Date.now(),
    },
  );
}

beforeEach(() => {
  closeOpenClawAgentDatabasesForTest();
  enqueueSystemEventMock.mockClear();
  loggerRecords.length = 0;
  mainThreadOwnerRead.refuse = false;
  authorityCapture.refuse = false;
  scheduleSessionDeliveryMock.mockReset();
  workerOwnerRead.failures = 0;
  spawnSubagentDirectMock.mockReset().mockResolvedValue({ status: "accepted" });
});

afterEach(() => {
  resetDelegateDispatchHedgesForTests();
  resetContinuationStateForTests();
  resetContinuationTracer();
  clearRuntimeConfigSnapshot();
  closeOpenClawAgentDatabasesForTest();
});

describe("fanout error isolation", () => {
  it("three delegates targeting different sessions: middle one fails, first and third still dispatch", async () => {
    const sessionKey = "session-fanout-isolation";
    await seedOwnerSession(sessionKey);

    // Each delegate fans out to a DIFFERENT target session via targetSessionKey:
    // one tool turn, N delegates, each with an independent target.
    await enqueuePendingDelegate(sessionKey, {
      task: "fanout-target-A",
      targetSessionKey: "channel:target-A",
    });
    await enqueuePendingDelegate(sessionKey, {
      task: "fanout-target-B",
      targetSessionKey: "channel:target-B",
    });
    await enqueuePendingDelegate(sessionKey, {
      task: "fanout-target-C",
      targetSessionKey: "channel:target-C",
    });

    // The MIDDLE delegate's spawn rejects mid-fanout. First and third succeed.
    spawnSubagentDirectMock
      .mockResolvedValueOnce({ status: "accepted" })
      .mockRejectedValueOnce(new Error("session-B delivery failure"))
      .mockResolvedValueOnce({ status: "accepted" });

    const queuedBefore = (
      await listCustodyRecordsForTest({
        ownerSessionKey: sessionKey,
        kinds: ["delegate"],
        statuses: ["queued"],
      })
    ).map((record) => record.recordId);
    expect(queuedBefore).toHaveLength(3);

    const result = await dispatchToolDelegates({
      sessionKey,
      chainState: { currentChainCount: 0, chainStartedAt: Date.now(), accumulatedChainTokens: 0 },
      ctx: { sessionKey },
      maxChainLength: 10,
      config: {
        enabled: true,
        defaultDelayMs: 15_000,
        minDelayMs: 5_000,
        maxDelayMs: 300_000,
        maxChainLength: 10,
        costCapTokens: 500_000,
        maxDelegatesPerTurn: 5,
        maxPendingWork: 32,
        crossSessionTargeting: "enabled",
        earlyWarningBand: 0.3125,
      },
    });

    // PARTIAL RESULTS: parent collected 2 successes + 1 failure.
    // The middle failure did NOT abort the third delegate.
    expect(result.dispatched).toBe(2);
    expect(result.rejected).toBe(1);
    expect(spawnSubagentDirectMock).toHaveBeenCalledTimes(3);

    // Per-delegate custody status is recorded independently. The thrown spawn
    // began after the claim, so its admission is unproven: the record fails as
    // spawn-interrupted and is never requeued (RFC §5.4.4, Q3).
    expect(
      (await readCustodyRecordForTest(expectDefined(queuedBefore.at(0), "first record id")))
        ?.status,
    ).toBe("succeeded");
    const middleRecordId = expectDefined(queuedBefore.at(1), "second record id");
    expect(await readCustodyRecordForTest(middleRecordId)).toMatchObject({
      status: "failed",
      failureReason: "spawn-interrupted",
    });
    expect(
      (await readCustodyRecordForTest(expectDefined(queuedBefore.at(2), "third record id")))
        ?.status,
    ).toBe("succeeded");

    // The targetSessionKey was preserved end-to-end for the surviving siblings —
    // proves the third delegate's fanout target was NOT clobbered by the
    // middle delegate's failure path.
    const spawnParams = spawnSubagentDirectMock.mock.calls.map(
      (call) => call[0] as Record<string, unknown>,
    );
    expect(spawnParams[0]).toMatchObject({ task: expect.stringContaining("fanout-target-A") });
    expect(spawnParams[2]).toMatchObject({ task: expect.stringContaining("fanout-target-C") });

    // The failure was surfaced to the originating session exactly once, and
    // only for the failing delegate — siblings did NOT generate noise. A thrown
    // spawn owes the durable interrupted notice (one session-delivery row plus
    // its in-memory fast-path event), not the pre-spawn "spawn failed" event.
    const failureEvents = enqueueSystemEventMock.mock.calls.filter(
      (call) =>
        typeof call[0] === "string" && call[0].includes(CONTINUATION_SPAWN_INTERRUPTED_NOTICE_TAG),
    );
    expect(failureEvents).toHaveLength(1);
    expect(failureEvents[0]?.[0]).toContain(`Delegate record ${middleRecordId}`);
    expect(failureEvents[0]?.[0]).toContain("fanout-target-B");
    expect(failureEvents[0]?.[1]).toMatchObject({
      sessionKey: resolveSystemEventQueueKey(sessionKey, "main"),
      trusted: true,
    });
    expect(
      enqueueSystemEventMock.mock.calls.filter(
        (call) => typeof call[0] === "string" && call[0].includes("DELEGATE spawn failed"),
      ),
    ).toHaveLength(0);
    const noticeRows = (
      await loadPendingSessionDeliveries(captureContinuationQueueContext())
    ).filter(
      (entry) =>
        entry.kind === "systemEvent" &&
        entry.text.includes(CONTINUATION_SPAWN_INTERRUPTED_NOTICE_TAG),
    );
    expect(noticeRows).toHaveLength(1);
    expect(noticeRows[0]).toMatchObject({
      sessionKey,
      idempotencyKey: `continuation-spawn-interrupted:record:${middleRecordId}`,
    });
  });

  it("first delegate fails: subsequent siblings are NOT short-circuited", async () => {
    // Inverse-position variant: failure at the HEAD of the fanout still
    // permits all tail siblings to dispatch. Pins that the dispatch loop
    // has no "stop on first error" path.
    const sessionKey = "session-fanout-head-failure";
    await seedOwnerSession(sessionKey);

    await enqueuePendingDelegate(sessionKey, {
      task: "head-fails",
      targetSessionKey: "channel:head",
    });
    await enqueuePendingDelegate(sessionKey, {
      task: "tail-1",
      targetSessionKey: "channel:tail-1",
    });
    await enqueuePendingDelegate(sessionKey, {
      task: "tail-2",
      targetSessionKey: "channel:tail-2",
    });

    spawnSubagentDirectMock
      .mockResolvedValueOnce({ status: "forbidden" })
      .mockResolvedValueOnce({ status: "accepted" })
      .mockResolvedValueOnce({ status: "accepted" });

    const queuedBefore = (
      await listCustodyRecordsForTest({
        ownerSessionKey: sessionKey,
        kinds: ["delegate"],
        statuses: ["queued"],
      })
    ).map((record) => record.recordId);

    const result = await dispatchToolDelegates({
      sessionKey,
      chainState: { currentChainCount: 0, chainStartedAt: Date.now(), accumulatedChainTokens: 0 },
      ctx: { sessionKey },
      maxChainLength: 10,
      config: {
        enabled: true,
        defaultDelayMs: 15_000,
        minDelayMs: 5_000,
        maxDelayMs: 300_000,
        maxChainLength: 10,
        costCapTokens: 500_000,
        maxDelegatesPerTurn: 5,
        maxPendingWork: 32,
        crossSessionTargeting: "enabled",
        earlyWarningBand: 0.3125,
      },
    });

    expect(result.dispatched).toBe(2);
    expect(result.rejected).toBe(1);
    expect(spawnSubagentDirectMock).toHaveBeenCalledTimes(3);
    expect(
      (await readCustodyRecordForTest(expectDefined(queuedBefore.at(0), "first record id")))
        ?.status,
    ).toBe("failed");
    expect(
      (await readCustodyRecordForTest(expectDefined(queuedBefore.at(1), "second record id")))
        ?.status,
    ).toBe("succeeded");
    expect(
      (await readCustodyRecordForTest(expectDefined(queuedBefore.at(2), "third record id")))
        ?.status,
    ).toBe("succeeded");
  });
});

describe("interrupted-spawn notice for the admitted requester", () => {
  const sessionKey = "agent:main:discord:channel:interrupted";
  const scope = { agentId: "main", sessionKey };
  const owner = { type: "human" as const, id: "owner" };
  const task = "interrupted-task";

  async function seedRequester(lifecycleRevision?: string): Promise<void> {
    await upsertSessionEntryCore(scope, {
      sessionId: "admitted-session",
      ...(lifecycleRevision ? { lifecycleRevision } : {}),
      updatedAt: Date.now(),
    });
  }

  function assignOwner(): void {
    assignSessionOwner(scope, { owner, assignedBy: owner, assignedAt: Date.now() });
  }

  function setOwnerColumns(type: string | null, id: string | null): void {
    const { changes } = openOpenClawAgentDatabase({ agentId: "main" })
      .db.prepare(
        "UPDATE session_nodes SET owner_actor_type = ?, owner_actor_id = ? WHERE session_key = ?",
      )
      .run(type, id, sessionKey);
    expect(Number(changes)).toBe(1);
  }

  const undecodableOwners = [
    { label: "a type but no id", write: () => setOwnerColumns("human", null) },
    { label: "an id but no type", write: () => setOwnerColumns(null, "owner") },
    { label: "an unknown type", write: () => setOwnerColumns("martian", "owner") },
    { label: "a blank id", write: () => setOwnerColumns("human", " ") },
  ];

  async function dispatchQueued(
    ownerSessionKey: string,
    freshSpawnRequesterOccurrence?: { sessionId: string; lifecycleRevision?: string },
  ) {
    return await dispatchToolDelegates({
      sessionKey: ownerSessionKey,
      chainState: { currentChainCount: 0, chainStartedAt: Date.now(), accumulatedChainTokens: 0 },
      ctx: { sessionKey: ownerSessionKey },
      maxChainLength: 10,
      ...(freshSpawnRequesterOccurrence ? { freshSpawnRequesterOccurrence } : {}),
    });
  }

  async function interruptSpawn(
    options: {
      ownerSessionKey?: string;
      freshSpawnRequesterOccurrence?: { sessionId: string; lifecycleRevision?: string };
      beforeDispatch?: (recordId: string) => void | Promise<void>;
      beforeThrow?: () => void | Promise<void>;
    } = {},
  ): Promise<string> {
    const ownerSessionKey = options.ownerSessionKey ?? sessionKey;
    await enqueuePendingDelegate(ownerSessionKey, { task });
    const [record] = await listCustodyRecordsForTest({
      ownerSessionKey,
      kinds: ["delegate"],
      statuses: ["queued"],
    });
    const { recordId } = expectDefined(record, "queued delegate");
    await options.beforeDispatch?.(recordId);
    spawnSubagentDirectMock.mockReset().mockImplementationOnce(async () => {
      await options.beforeThrow?.();
      throw new Error("spawn lost");
    });
    await dispatchQueued(ownerSessionKey, options.freshSpawnRequesterOccurrence);
    expect(spawnSubagentDirectMock).toHaveBeenCalledTimes(1);
    expect(await readCustodyRecordForTest(recordId)).toMatchObject({
      status: "failed",
      failureReason: "spawn-interrupted",
    });
    return recordId;
  }

  function interruptedNoticeEvents(): unknown[] {
    return enqueueSystemEventMock.mock.calls.filter(([text]) =>
      String(text).includes(CONTINUATION_SPAWN_INTERRUPTED_NOTICE_TAG),
    );
  }

  async function expectOneNotice(recordId: string, binding: object): Promise<void> {
    const rows = await loadPendingSessionDeliveries(captureContinuationQueueContext());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "systemEvent",
      idempotencyKey: `continuation-spawn-interrupted:record:${recordId}`,
    });
    expect(rows[0]).toMatchObject(binding);
    expect(interruptedNoticeEvents()).toHaveLength(1);
  }

  async function expectOneHeldNotice(recordId: string): Promise<void> {
    const record = await readCustodyRecordForTest(recordId);
    expect(record).toMatchObject({ status: "failed", failureReason: "spawn-interrupted" });
    expect(record?.terminalNoticePending).toBeUndefined();
    expect(await loadPendingSessionDeliveries(captureContinuationQueueContext())).toEqual([]);
    expect(interruptedNoticeEvents()).toEqual([]);
    const rows = openOpenClawStateDatabase()
      .db.prepare(
        "SELECT status, entry_json FROM delivery_queue_entries WHERE queue_name = 'session' AND session_key = ?",
      )
      .all(sessionKey);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "held" });
    expect(JSON.parse(String(rows[0]?.entry_json))).toMatchObject({
      kind: "systemEvent",
      idempotencyKey: `continuation-spawn-interrupted:record:${recordId}`,
      text: expect.stringContaining(task),
    });

    const { handleContinuationsCommand } = await import("../reply/commands-continuations.js");
    const { baseCommandTestConfig, buildCommandTestParams } =
      await import("../reply/commands.test-harness.js");
    const command = buildCommandTestParams("/continuations", baseCommandTestConfig);
    command.sessionKey = sessionKey;
    command.command.senderIsOwner = true;
    const listing = (await handleContinuationsCommand(command, true))?.reply?.text ?? "";
    expect(listing).toContain("Held recovery claims (1, payload omitted):");
    expect(listing).toContain(recordId);
    expect(listing).not.toContain(task);
  }

  it.each([
    { name: "without a lifecycleRevision", lifecycleRevision: undefined, key: sessionKey },
    { name: "with a lifecycleRevision", lifecycleRevision: "life-1", key: sessionKey },
    {
      name: "elected with an unscoped key",
      lifecycleRevision: undefined,
      key: "discord:channel:interrupted",
    },
  ])("delivers once to an ownerless requester $name", async ({ lifecycleRevision, key }) => {
    await seedRequester(lifecycleRevision);
    const recordId = await interruptSpawn({ ownerSessionKey: key });
    await expectOneNotice(recordId, {
      expectedRequesterOccurrence: {
        sessionId: "admitted-session",
        ...(lifecycleRevision ? { lifecycleRevision } : {}),
        ownerAbsent: true,
      },
    });
  });

  // A PostgreSQL Gateway refuses session store reads on its main thread.
  it.each([
    { name: "before the claim", refuseAtClaim: true },
    { name: "only once the spawn is interrupted", refuseAtClaim: false },
  ])(
    "delivers once to an ownerless requester when main-thread reads are refused $name",
    async ({ refuseAtClaim }) => {
      await seedRequester();
      mainThreadOwnerRead.refuse = refuseAtClaim;
      const recordId = await interruptSpawn({
        beforeThrow: () => {
          mainThreadOwnerRead.refuse = true;
        },
      });
      await expectOneNotice(recordId, {
        expectedRequesterOccurrence: { sessionId: "admitted-session", ownerAbsent: true },
      });
      expect(await readCustodyRecordForTest(recordId)).not.toHaveProperty(
        "terminalNoticePending",
        "delegate-spawn-interrupted",
      );
    },
  );

  // Claiming without an occurrence would leave an interrupted spawn's notice held forever.
  it("leaves the delegate queued until its ownerless requester can be read, then delivers once", async () => {
    await seedRequester();
    const recordId = await interruptSpawn({
      beforeDispatch: async (queuedId) => {
        workerOwnerRead.failures = 1;
        expect(await dispatchQueued(sessionKey)).toMatchObject({ dispatched: 0, rejected: 0 });
        expect(workerOwnerRead.failures).toBe(0);
        expect(spawnSubagentDirectMock).not.toHaveBeenCalled();
        expect(await readCustodyRecordForTest(queuedId)).toMatchObject({ status: "queued" });
        const armed = loggerRecords.flatMap(
          ({ message }) => message.match(/delegate-hedge-armed\] fireIn=(\d+)ms/)?.[1] ?? [],
        );
        expect(armed).toHaveLength(1);
        expect(Number(armed[0])).toBeGreaterThanOrEqual(1_000);
      },
    });
    await expectOneNotice(recordId, {
      expectedRequesterOccurrence: { sessionId: "admitted-session", ownerAbsent: true },
    });
  });

  it("claims on the caller's occurrence when the requester can't be read, then holds the unproven notice", async () => {
    await seedRequester("life-1");
    const occurrence = { sessionId: "admitted-session", lifecycleRevision: "life-1" };
    const recordId = await interruptSpawn({
      freshSpawnRequesterOccurrence: occurrence,
      beforeDispatch: () => {
        workerOwnerRead.failures = 1;
      },
    });
    expect(workerOwnerRead.failures).toBe(0);
    await expectOneHeldNotice(recordId);
  });

  it("delivers once when the caller names the ownerless requester", async () => {
    await seedRequester("life-1");
    const occurrence = { sessionId: "admitted-session", lifecycleRevision: "life-1" };
    const recordId = await interruptSpawn({ freshSpawnRequesterOccurrence: occurrence });
    await expectOneNotice(recordId, {
      expectedRequesterOccurrence: { ...occurrence, ownerAbsent: true },
    });
  });

  it("schedules the committed notice when its ownerless binding can't be read", async () => {
    await seedRequester("life-1");
    await interruptSpawn({
      beforeThrow: () => {
        authorityCapture.refuse = true;
      },
    });
    const rows = await loadPendingSessionDeliveries(captureContinuationQueueContext());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      expectedRequesterOccurrence: {
        sessionId: "admitted-session",
        lifecycleRevision: "life-1",
        ownerAbsent: true,
      },
    });
    expect(interruptedNoticeEvents()).toEqual([]);
    expect(scheduleSessionDeliveryMock.mock.calls.map(([entryId]) => entryId)).toEqual([
      rows[0]?.id,
    ]);
  });

  it("still delivers once to an owned requester, bound to that owner", async () => {
    await seedRequester("life-1");
    assignOwner();
    const recordId = await interruptSpawn();
    await expectOneNotice(recordId, {
      recipientAuthority: {
        noticeTarget: { agentId: "main", sessionKey, ownerType: owner.type, ownerId: owner.id },
        noticeOccurrence: { sessionId: "admitted-session", lifecycleRevision: "life-1" },
      },
    });
  });

  it.each<{
    name: string;
    lifecycleRevision?: string;
    freshSpawn?: boolean;
    arrange?: () => void;
    beforeThrow?: () => void | Promise<void>;
  }>([
    {
      name: "an owned requester has no lifecycleRevision",
      arrange: assignOwner,
    },
    {
      name: "an owner is assigned before the notice is written",
      beforeThrow: assignOwner,
    },
    {
      name: "the caller-named requester gains an owner",
      lifecycleRevision: "life-1",
      freshSpawn: true,
      beforeThrow: assignOwner,
    },
    {
      name: "the occupant is replaced before the notice is written",
      beforeThrow: async () => {
        await upsertSessionEntryCore(scope, { sessionId: "replacement", updatedAt: Date.now() });
      },
    },
    {
      name: "the occupant gains a lifecycleRevision before the notice is written",
      beforeThrow: async () => {
        await upsertSessionEntryCore(scope, { lifecycleRevision: "life-2", updatedAt: Date.now() });
      },
    },
    ...undecodableOwners.flatMap(({ label, write }) => [
      {
        name: `the admitted owner has ${label}, with a lifecycleRevision`,
        lifecycleRevision: "life-1",
        arrange: write,
      },
      { name: `the admitted owner has ${label} and no lifecycleRevision`, arrange: write },
      { name: `the owner has ${label} before the notice is written`, beforeThrow: write },
      {
        name: `the owner has ${label} before the notice is written, with a lifecycleRevision`,
        lifecycleRevision: "life-1",
        beforeThrow: write,
      },
    ]),
  ])(
    "holds the notice when $name",
    async ({ lifecycleRevision, freshSpawn, arrange, beforeThrow }) => {
      await seedRequester(lifecycleRevision);
      arrange?.();
      const recordId = await interruptSpawn({
        ...(freshSpawn
          ? { freshSpawnRequesterOccurrence: { sessionId: "admitted-session", lifecycleRevision } }
          : {}),
        beforeThrow,
      });

      await expectOneHeldNotice(recordId);
    },
  );
});
