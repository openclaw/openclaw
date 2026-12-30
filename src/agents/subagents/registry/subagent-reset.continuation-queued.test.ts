// Continuation (karmaterminal): /new and /reset keep the elections the replaced head had not driven
// yet (karmaterminal/openclaw#1271). Real reset entry points (chat /reset and Gateway
// sessions.reset), real custody, registry and SQLite state; only the spawn owner and the reply
// runner are doubles, so each spawn and each continuation wake is counted where it would start.
// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { useSubagentControlFixture } from "./subagent-control.test-support.js";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetContinuationCustodyProjection } from "../../../auto-reply/continuation/custody/custody-projection.js";
import {
  hydrateContinuationCustody,
  listContinuationRecords,
} from "../../../auto-reply/continuation/custody/custody-store.js";
import { custodyStateForTest } from "../../../auto-reply/continuation/custody/custody.test-support.js";
import { recoverPendingContinuationDelegates } from "../../../auto-reply/continuation/delegate-dispatch-recovery.js";
import {
  dispatchToolDelegates,
  resetDelegateDispatchHedgesForTests,
} from "../../../auto-reply/continuation/delegate-dispatch.js";
import {
  consumePendingDelegates,
  enqueuePendingDelegate,
} from "../../../auto-reply/continuation/delegate-store.js";
import { resetContinuationWorkDispatchForTests } from "../../../auto-reply/continuation/work-dispatch.js";
import { enqueuePendingWork } from "../../../auto-reply/continuation/work-store.test-support.js";
import { finalizeInboundContext } from "../../../auto-reply/reply/inbound-context.js";
import { clearReplacedSessionRuntimeState } from "../../../auto-reply/reply/session-init-reset-cleanup.js";
import { initSessionState } from "../../../auto-reply/reply/session.js";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../../config/config.js";
import { setRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import { createChatAbortContext } from "../../../gateway/server-methods/chat.abort.test-helpers.js";
import { sessionDeleteHandlers } from "../../../gateway/server-methods/sessions-delete.js";
import { sessionMutationHandlers } from "../../../gateway/server-methods/sessions-mutations.js";
import { openOpenClawStateDatabase } from "../../../state/openclaw-state-db.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import {
  childKey,
  createResetRetentionFixture,
  parentKey,
} from "./subagent-reset.continuation-retention.test-support.js";
import { resolveSubagentDisplayStatus } from "./subagent-session-metrics.js";

const doubles = vi.hoisted(() => ({
  spawns: [] as Array<{ task: string; childRunId?: string; at: number }>,
  wakes: [] as Array<{ sessionKey: string; body: string; at: number }>,
  // Holds the next spawn until released, to land a reset between claim and spawn.
  spawnGate: undefined as Promise<void> | undefined,
  spawnReached: undefined as (() => void) | undefined,
}));

// mock-isolation: the spawn owner records each launch and admits it, or reports a pre-dispatch
// admission cancel the way the real owner does (a phaseless `cancelled`, RFC §5.4.4).
vi.mock("../spawn/subagent-spawn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../spawn/subagent-spawn.js")>()),
  spawnSubagentDirect: async (
    params: { task: string; continuationChildRunId?: string },
    context: { continuationDelegateAdmission?: { assertCurrent(boundary: string): void } },
  ) => {
    if (doubles.spawnGate) {
      doubles.spawnReached?.();
      await doubles.spawnGate;
    }
    try {
      context.continuationDelegateAdmission?.assertCurrent("child-session");
    } catch (error) {
      return { status: "cancelled", error: String(error) };
    }
    doubles.spawns.push({
      task: params.task,
      childRunId: params.continuationChildRunId,
      at: Date.now(),
    });
    return {
      status: "accepted",
      childSessionKey: childKey(`spawned-${doubles.spawns.length}`),
      runId: params.continuationChildRunId,
    };
  },
}));

// mock-isolation: the reply runner records the continuation wake turn it was asked to run.
vi.mock("../../../auto-reply/reply/get-reply.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../auto-reply/reply/get-reply.js")>()),
  getReplyFromConfig: async (
    ctx: { SessionKey: string; Body: string },
    opts: {
      onPreparedAgentRunStart?: (run: { runId: string }) => void;
      onAgentRunTerminalOutcome?: (outcome: "completed") => void;
    },
  ) => {
    doubles.wakes.push({ sessionKey: ctx.SessionKey, body: ctx.Body, at: Date.now() });
    opts.onPreparedAgentRunStart?.({ runId: `wake-run-${doubles.wakes.length}` });
    opts.onAgentRunTerminalOutcome?.("completed");
    return { text: "woke" };
  },
}));

const fixture = useSubagentControlFixture();
const { writeSession, addChild, returnFrom, returnRows, replay, drain, queuedEvents } =
  createResetRetentionFixture(() => fixture.stateDir);

beforeEach(async () => {
  doubles.spawns.length = 0;
  doubles.wakes.length = 0;
  doubles.spawnGate = undefined;
  doubles.spawnReached = undefined;
  const config = {
    agents: { defaults: { workspace: fixture.stateDir, continuation: { enabled: true } } },
  };
  await writeFile(path.join(fixture.stateDir, "openclaw.json"), JSON.stringify(config));
  setRuntimeConfigSnapshot(config);
  await captureRuntimeConfigAsyncReader()();
  await hydrateContinuationCustody();
});

afterEach(() => {
  resetContinuationWorkDispatchForTests();
  resetDelegateDispatchHedgesForTests();
  resetContinuationCustodyProjection();
});

const SETTLE_MS = 8_000;
const WAITING = "waiting for external continuation";
const readRecord = async (recordId: string) =>
  (await listContinuationRecords({ recordIds: [recordId] }))[0];
async function expectHeldRecordNotice(recordId: string, task: string) {
  const source = await readRecord(recordId);
  expect(source?.status).toBe("failed");
  expect(source?.terminalNoticePending).toBeUndefined();
  const rows = openOpenClawStateDatabase()
    .db.prepare(
      "SELECT entry_json FROM delivery_queue_entries WHERE queue_name='session' AND session_key=? AND status='held'",
    )
    .all(parentKey);
  expect(rows).toHaveLength(1);
  expect(JSON.parse(String(rows[0]?.entry_json))).toMatchObject({
    idempotencyKey: `continuation-spawn-interrupted:record:${recordId}`,
    text: expect.stringContaining(task),
  });
}
/** When the wake was claimed for its turn: the durable release time, not the double's clock. */
const releasedAt = async (recordId: string) => {
  const record = await readRecord(recordId);
  return record ? (custodyStateForTest(record).releasedAt as number) : undefined;
};

function adminCall<P>(params: P) {
  const respond = vi.fn();
  return {
    respond,
    request: {
      params,
      context: createChatAbortContext({
        getRuntimeConfig,
        getSessionEventSubscriberConnIds: () => new Set(),
      }) as never,
      respond,
      client: { connect: { scopes: ["operator.admin"] } } as never,
      req: { type: "req" as const, id: "queued", method: "sessions" },
      isWebchatConnect: () => false,
    },
  };
}

async function reset(boundary: "chat" | "rpc", sessionKey = parentKey): Promise<void> {
  if (boundary === "chat") {
    const result = await initSessionState({
      ctx: finalizeInboundContext({
        Body: "/new",
        From: "telegram:123",
        To: "telegram:123",
        ChatType: "direct",
        SessionKey: sessionKey,
        Provider: "telegram",
      }),
      cfg: getRuntimeConfig(),
      commandAuthorized: true,
    });
    expect(result.resetTriggered).toBe(true);
    return;
  }
  const { respond, request } = adminCall({ key: sessionKey });
  await sessionMutationHandlers["sessions.reset"]!(request);
  expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true }), undefined);
}

/** A continue_work elected while the head was idle, due `dueInMs` from now. */
async function electWork(reason: string, dueInMs: number, sessionKey = parentKey) {
  const electedAt = Date.now();
  const work = await enqueuePendingWork({
    sessionKey,
    hop: 1,
    delayMs: dueInMs,
    electedAt,
    dueAt: electedAt + dueInMs,
    anchorFinalizedAt: electedAt,
    maxChainLength: 8,
    reason,
  });
  return { recordId: work!.flowId!, dueAt: work!.dueAt };
}

const wakesFor = (reason: string) => doubles.wakes.filter((wake) => wake.body.includes(reason));
const spawnsFor = (task: string) => doubles.spawns.filter((spawn) => spawn.task.includes(task));

it.each(["chat", "rpc"] as const)(
  "%s reset keeps a queued delegate, which spawns once for the successor",
  async (boundary) => {
    await writeSession(parentKey, "parent", "before-reset");
    const delegate = await enqueuePendingDelegate(parentKey, {
      task: "search the winter annex fire",
      delayMs: 300,
    });

    await reset(boundary);

    expect(await readRecord(delegate.recordId)).toMatchObject({ status: "queued" });
    await vi.waitFor(
      async () => {
        expect(spawnsFor("winter annex")).toHaveLength(1);
        expect(await readRecord(delegate.recordId)).toMatchObject({
          status: "succeeded",
          handoff: { target: "subagent_runs" },
        });
      },
      { timeout: SETTLE_MS },
    );
    await delay(400);
    expect(spawnsFor("winter annex")).toHaveLength(1);
  },
);

it.each(["chat", "rpc"] as const)(
  "%s reset keeps a queued continue_work, which wakes the successor once at its original due time",
  async (boundary) => {
    await writeSession(parentKey, "parent", "before-reset");
    const work = await electWork("resume the annex search", 1_200);

    await reset(boundary);

    expect(await readRecord(work.recordId)).toMatchObject({ status: "queued", dueAt: work.dueAt });
    await vi.waitFor(() => expect(wakesFor("resume the annex search")).toHaveLength(1), {
      timeout: SETTLE_MS,
    });
    const [wake] = wakesFor("resume the annex search");
    expect(wake).toMatchObject({ sessionKey: parentKey });
    expect(wake!.body).toContain("[continuation:wake]");
    await vi.waitFor(async () =>
      expect(await readRecord(work.recordId)).toMatchObject({ status: "succeeded" }),
    );
    expect(await releasedAt(work.recordId)).toBeGreaterThanOrEqual(work.dueAt);
    await delay(400);
    expect(wakesFor("resume the annex search")).toHaveLength(1);
  },
);

it("two head swaps before the due time still wake once, not postponed", async () => {
  await writeSession(parentKey, "parent", "before-reset");
  const work = await electWork("one wake across two swaps", 1_500);

  await reset("chat");
  await reset("rpc");

  expect(await readRecord(work.recordId)).toMatchObject({ status: "queued", dueAt: work.dueAt });
  await vi.waitFor(() => expect(wakesFor("one wake across two swaps")).toHaveLength(1), {
    timeout: SETTLE_MS,
  });
  await vi.waitFor(async () =>
    expect(await readRecord(work.recordId)).toMatchObject({ status: "succeeded" }),
  );
  // Not re-based on either reset: the wake is claimed at the elected due time, not a delay later.
  const claimedAt = await releasedAt(work.recordId);
  expect(claimedAt).toBeGreaterThanOrEqual(work.dueAt);
  expect(claimedAt).toBeLessThan(work.dueAt + 1_000);
  await delay(400);
  expect(wakesFor("one wake across two swaps")).toHaveLength(1);
});

it("an automatic reset with no retention scope re-arms the kept wake in its post-commit cleanup", async () => {
  await writeSession(parentKey, "before-rollover", "before-reset");
  const work = await electWork("wake after an automatic rollover", 600);
  // The rollover committed the successor; agent-command then runs the post-commit cleanup.
  const storePath = await writeSession(parentKey, "after-rollover", "after-reset");
  await clearReplacedSessionRuntimeState({
    sessionKey: parentKey,
    storePath,
    agentId: "main",
    previousSessionEntry: { sessionId: "before-rollover" },
    previousSessionEndReason: "reset",
  });

  await vi.waitFor(() => expect(wakesFor("wake after an automatic rollover")).toHaveLength(1), {
    timeout: SETTLE_MS,
  });
  expect(await releasedAt(work.recordId)).toBeGreaterThanOrEqual(work.dueAt);
});

it("a delegate claimed before the reset is forgotten and fenced at /reset: resuming the paused claimant never spawns for the successor or re-persists the payload (ROUND 2 ruling)", async () => {
  await writeSession(parentKey, "parent", "before-reset");
  const secretTask = "claimed across the swap";
  const delegate = await enqueuePendingDelegate(parentKey, { task: secretTask });
  let reached!: () => void;
  const atSpawn = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let release!: () => void;
  doubles.spawnGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  doubles.spawnReached = reached;
  // The replaced head's own drain: it claims the delegate, then /reset lands while paused in spawn.
  const replacedHeadDrain = dispatchToolDelegates({
    sessionKey: parentKey,
    chainState: { currentChainCount: 0, chainStartedAt: Date.now(), accumulatedChainTokens: 0 },
    ctx: { sessionKey: parentKey },
    maxChainLength: 8,
  });
  await atSpawn;
  expect(await readRecord(delegate.recordId)).toMatchObject({ status: "running" });

  await reset("rpc");
  // ROUND 2/4 ruling (Option A): /reset immediately scrubs the active claim's task/payload and
  // bumps revision so the paused claimant is fenced at its commit point.
  const afterReset = await readRecord(delegate.recordId);
  expect(afterReset).toMatchObject({
    status: "running",
    phase: "Held after session reset: payload released",
  });
  expect(afterReset?.stateJson).not.toContain(secretTask);

  doubles.spawnGate = undefined;
  release();
  await replacedHeadDrain;

  // Resuming the paused claimant must never spawn, requeue, or re-persist the pre-reset task.
  expect(spawnsFor(secretTask)).toHaveLength(0);
  const afterResume = await readRecord(delegate.recordId);
  expect(afterResume).toMatchObject({
    status: "running",
    phase: "Held after session reset: payload released",
  });
  expect(afterResume?.stateJson).not.toContain(secretTask);

  // Neither successor drain nor cold recovery spawns or redirects the reset-covered claim.
  await dispatchToolDelegates({
    sessionKey: parentKey,
    chainState: { currentChainCount: 0, chainStartedAt: Date.now(), accumulatedChainTokens: 0 },
    ctx: { sessionKey: parentKey },
    maxChainLength: 8,
  });
  await recoverPendingContinuationDelegates({ includeRunningUpdatedAtOrBefore: Date.now() });
  expect(spawnsFor(secretTask)).toHaveLength(0);

  const { handleContinuationsCommand } =
    await import("../../../auto-reply/reply/commands-continuations.js");
  const { baseCommandTestConfig, buildCommandTestParams } =
    await import("../../../auto-reply/reply/commands.test-harness.js");
  const cmdParams = buildCommandTestParams("/continuations", baseCommandTestConfig);
  cmdParams.sessionKey = parentKey;
  cmdParams.agentId = "main";
  cmdParams.command.senderIsOwner = true;
  const listing = (await handleContinuationsCommand(cmdParams, true))?.reply?.text ?? "";
  expect(listing).toContain(delegate.recordId);
  expect(listing).toContain("Held recovery claims");
  expect(listing).not.toContain(secretTask);
});

it("a claim the reset kept and a crash left unresolved never spawns, never redirects a notice to the successor, releases its content, and stays held", async () => {
  await writeSession(parentKey, "parent", "before-reset");
  const canaryTask = "crash between claim and spawn secret-canary-4419";
  const delegate = await enqueuePendingDelegate(parentKey, {
    task: canaryTask,
  });
  // Claimed, and the process that claimed it died before spawning.
  expect(await consumePendingDelegates(parentKey)).toHaveLength(1);

  await reset("chat");

  const afterReset = await readRecord(delegate.recordId);
  expect(afterReset).toMatchObject({
    status: "running",
    phase: "Held after session reset: payload released",
  });
  expect(afterReset?.stateJson).not.toContain(canaryTask);
  expect(afterReset?.stateJson).toContain('"lifecycleRevision":"before-reset"');

  // Gateway boot resolves the unresolved claim from subagent_runs: no row, no second child,
  // and no redirected interrupted notice to the post-reset successor.
  await recoverPendingContinuationDelegates({ includeRunningUpdatedAtOrBefore: Date.now() });
  await recoverPendingContinuationDelegates({ includeRunningUpdatedAtOrBefore: Date.now() });
  expect(spawnsFor(canaryTask)).toHaveLength(0);
  expect(doubles.spawns).toHaveLength(0);
  expect(await readRecord(delegate.recordId)).toMatchObject({
    status: "running",
    phase: "Held after session reset: payload released",
  });
});

it("reset adoption advances only children whose saved requester revision matches mark.fromRevision", async () => {
  const { markContinuationRunsRetainedByReset, settleContinuationResetRetentions } =
    await import("./subagent-continuation-reset-retention.js");
  await writeSession(parentKey, "parent", "r1");
  await addChild("older-r0", true);
  await addChild("pred-r1", true);
  const older = subagentRuns.get("older-r0")!;
  const pred = subagentRuns.get("pred-r1")!;
  subagentRuns.set("older-r0", {
    ...older,
    completionRequesterSessionId: "parent",
    completionRequesterLifecycleRevision: "r0",
  });
  subagentRuns.set("pred-r1", {
    ...pred,
    completionRequesterSessionId: "parent",
    completionRequesterLifecycleRevision: "r1",
  });

  const marked = await markContinuationRunsRetainedByReset({
    cfg: getRuntimeConfig(),
    reset: { resetId: "reset-r1-to-r2", sessionKey: parentKey, agentId: "main" },
    fromRevision: "r1",
    toRevision: "r2",
  });
  expect(marked).toEqual(expect.arrayContaining(["older-r0", "pred-r1"]));

  await settleContinuationResetRetentions(
    new Map([
      ["older-r0", { expected: subagentRuns.get("older-r0")!, state: "adopted" }],
      ["pred-r1", { expected: subagentRuns.get("pred-r1")!, state: "adopted" }],
    ]),
  );

  // Only the proved immediate predecessor (r1) transfers to r2; older r0 stays at r0 so it holds.
  expect(subagentRuns.get("pred-r1")?.completionRequesterLifecycleRevision).toBe("r2");
  expect(subagentRuns.get("older-r0")?.completionRequesterLifecycleRevision).toBe("r0");
});

it("an owed interrupted notice from a pre-reset occurrence is never delivered to the replacement requester", async () => {
  const { updateContinuationRecords } =
    await import("../../../auto-reply/continuation/custody/custody-store.js");
  const { peekSystemEventEntries } = await import("../../../infra/system-events.js");
  await writeSession(parentKey, "parent", "r1-before-reset");
  const secretTask = "owed-notice-secret-task-7192";
  const delegate = await enqueuePendingDelegate(parentKey, { task: secretTask });
  const [claimed] = await consumePendingDelegates(parentKey);
  expect(claimed?.claimedRequesterOccurrence).toEqual({
    sessionId: "parent",
    lifecycleRevision: "r1-before-reset",
    ownerAbsent: true,
  });
  const current = (await readRecord(delegate.recordId))!;
  // Simulate crash between terminalization (failed + terminalNoticePending) and notice settlement.
  const updated = await updateContinuationRecords(
    [
      {
        recordId: current.recordId,
        ownerSessionKey: parentKey,
        expectedRevision: current.revision,
        patch: {
          status: "failed",
          phase: "Delegate spawn interrupted before admission could be proven",
          failureReason: "spawn-interrupted",
          terminalNoticePending: "delegate-spawn-interrupted",
        },
      },
    ],
    { now: Date.now() },
  );
  expect(updated.outcome).toBe("applied");

  // Session is replaced (new sessionId + lifecycleRevision).
  await writeSession(parentKey, "parent-replacement", "r2-after-reset");
  await recoverPendingContinuationDelegates({ includeRunningUpdatedAtOrBefore: Date.now() });
  await recoverPendingContinuationDelegates({ includeRunningUpdatedAtOrBefore: Date.now() });

  const notices = peekSystemEventEntries(parentKey).filter((entry) =>
    entry.text.includes("delegate-spawn-interrupted"),
  );
  expect(notices).toHaveLength(0);
  // Row 1: obligation is preserved (not dropped) and inspectable via /continuations without content.
  await expectHeldRecordNotice(delegate.recordId, secretTask);
  const { handleContinuationsCommand } =
    await import("../../../auto-reply/reply/commands-continuations.js");
  const { baseCommandTestConfig, buildCommandTestParams } =
    await import("../../../auto-reply/reply/commands.test-harness.js");
  const cmdParams = buildCommandTestParams("/continuations", baseCommandTestConfig);
  cmdParams.sessionKey = parentKey;
  cmdParams.agentId = "main";
  cmdParams.command.senderIsOwner = true;
  const listing = (await handleContinuationsCommand(cmdParams, true))?.reply?.text ?? "";
  expect(listing).toContain(delegate.recordId);
  expect(listing).toContain("held: interrupted notice suppressed");
  expect(listing).not.toContain(secretTask);
});

it("an owed interrupted notice with no captured occurrence is held intact without exposing task text (1a)", async () => {
  const { claimContinuationSpawnAttempt, updateContinuationRecords } =
    await import("../../../auto-reply/continuation/custody/custody-store.js");
  const { peekSystemEventEntries } = await import("../../../infra/system-events.js");
  const { handleContinuationsCommand } =
    await import("../../../auto-reply/reply/commands-continuations.js");
  const { baseCommandTestConfig, buildCommandTestParams } =
    await import("../../../auto-reply/reply/commands.test-harness.js");
  await writeSession(parentKey, "parent", "r1-live");
  const secretTask = "unproven-no-occurrence-secret-task-8314";
  const delegate = await enqueuePendingDelegate(parentKey, { task: secretTask });
  // Legacy/unproven claim: claimed without capturing claimedRequesterOccurrence.
  const claimed = await claimContinuationSpawnAttempt({
    recordId: delegate.recordId,
    ownerSessionKey: parentKey,
    expectedRevision: delegate.revision,
    now: Date.now(),
  });
  expect(claimed.outcome).toBe("claimed");
  const current = (await readRecord(delegate.recordId))!;
  const updated = await updateContinuationRecords(
    [
      {
        recordId: current.recordId,
        ownerSessionKey: parentKey,
        expectedRevision: current.revision,
        patch: {
          status: "failed",
          phase: "Delegate spawn interrupted before admission could be proven",
          failureReason: "spawn-interrupted",
          terminalNoticePending: "delegate-spawn-interrupted",
        },
      },
    ],
    { now: Date.now() },
  );
  expect(updated.outcome).toBe("applied");

  await recoverPendingContinuationDelegates({ includeRunningUpdatedAtOrBefore: Date.now() });

  const notices = peekSystemEventEntries(parentKey).filter((entry) =>
    entry.text.includes("delegate-spawn-interrupted"),
  );
  expect(notices).toHaveLength(0);
  await expectHeldRecordNotice(delegate.recordId, secretTask);
  const cmdParams = buildCommandTestParams("/continuations", baseCommandTestConfig);
  cmdParams.sessionKey = parentKey;
  cmdParams.agentId = "main";
  cmdParams.command.senderIsOwner = true;
  const listing = (await handleContinuationsCommand(cmdParams, true))?.reply?.text ?? "";
  expect(listing).toContain(delegate.recordId);
  expect(listing).toContain("held: interrupted notice suppressed");
  expect(listing).not.toContain(secretTask);
});

it("a queued interrupted notice bound to r1 is refused on restart replay after replacement to r2 and stays inspectable without payload (1b)", async () => {
  const { updateContinuationRecords } =
    await import("../../../auto-reply/continuation/custody/custody-store.js");
  const { deliverOwedDelegateNotice } =
    await import("../../../auto-reply/continuation/delegate-spawn-interrupted.js");
  const { recoverPendingProducedSessionDeliveries } =
    await import("../../../gateway/server-restart-sentinel.js");
  const { captureOpenClawStateWorkerContext } =
    await import("../../../state/openclaw-state-worker-context.js");
  const { drainSystemEventEntries, peekSystemEventEntries } =
    await import("../../../infra/system-events.js");
  const { handleContinuationsCommand } =
    await import("../../../auto-reply/reply/commands-continuations.js");
  const { baseCommandTestConfig, buildCommandTestParams } =
    await import("../../../auto-reply/reply/commands.test-harness.js");

  await writeSession(parentKey, "parent-r1", "r1-orig");
  const secretTask = "queued-notice-r1-secret-task-9421";
  const delegate = await enqueuePendingDelegate(parentKey, { task: secretTask });
  const [claimed] = await consumePendingDelegates(parentKey);
  expect(claimed?.claimedRequesterOccurrence).toEqual({
    sessionId: "parent-r1",
    lifecycleRevision: "r1-orig",
    ownerAbsent: true,
  });
  const current = (await readRecord(delegate.recordId))!;
  const updated = await updateContinuationRecords(
    [
      {
        recordId: current.recordId,
        ownerSessionKey: parentKey,
        expectedRevision: current.revision,
        patch: {
          status: "failed",
          phase: "Delegate spawn interrupted before admission could be proven",
          failureReason: "spawn-interrupted",
          terminalNoticePending: "delegate-spawn-interrupted",
        },
      },
    ],
    { now: Date.now() },
  );
  expect(updated.outcome).toBe("applied");

  // Queue the notice while r1 is still live, then simulate crash before prompt adoption.
  const settled = await deliverOwedDelegateNotice((await readRecord(delegate.recordId)) as never);
  expect(settled?.entryId).toBeDefined();
  drainSystemEventEntries(parentKey);

  // Replace the session to r2 before restart replay runs.
  await writeSession(parentKey, "parent-r2", "r2-replacement");
  await recoverPendingProducedSessionDeliveries({
    deps: {} as never,
    queueContext: captureOpenClawStateWorkerContext(),
    log: { info: () => {}, warn: () => {}, error: () => {} },
    maxEnqueuedAt: Date.now() + 1_000,
  });

  const notices = peekSystemEventEntries(parentKey).filter((entry) =>
    entry.text.includes("delegate-spawn-interrupted"),
  );
  expect(notices).toHaveLength(0);

  const cmdParams = buildCommandTestParams("/continuations", baseCommandTestConfig);
  cmdParams.sessionKey = parentKey;
  cmdParams.agentId = "main";
  cmdParams.command.senderIsOwner = true;
  const listing = (await handleContinuationsCommand(cmdParams, true))?.reply?.text ?? "";
  expect(listing).toContain(delegate.recordId);
  expect(listing).toContain("held: interrupted notice suppressed");
  expect(listing).not.toContain(secretTask);
});

it("a failed still-owed delegate has its task scrubbed immediately at /reset while retaining non-content obligation (3b)", async () => {
  const { updateContinuationRecords } =
    await import("../../../auto-reply/continuation/custody/custody-store.js");
  const { handleContinuationsCommand } =
    await import("../../../auto-reply/reply/commands-continuations.js");
  const { baseCommandTestConfig, buildCommandTestParams } =
    await import("../../../auto-reply/reply/commands.test-harness.js");
  await writeSession(parentKey, "parent", "r1-before-reset-3b");
  const secretTask = "failed-owed-secret-task-3b-6617";
  const delegate = await enqueuePendingDelegate(parentKey, { task: secretTask });
  expect(await consumePendingDelegates(parentKey)).toHaveLength(1);
  const current = (await readRecord(delegate.recordId))!;
  const updated = await updateContinuationRecords(
    [
      {
        recordId: current.recordId,
        ownerSessionKey: parentKey,
        expectedRevision: current.revision,
        patch: {
          status: "failed",
          phase: "Delegate spawn interrupted before admission could be proven",
          failureReason: "spawn-interrupted",
          terminalNoticePending: "delegate-spawn-interrupted",
        },
      },
    ],
    { now: Date.now() },
  );
  expect(updated.outcome).toBe("applied");

  await reset("chat");

  const afterReset = await readRecord(delegate.recordId);
  expect(afterReset).toMatchObject({
    status: "failed",
    phase: "Held after session reset: payload released",
    terminalNoticePending: "delegate-spawn-interrupted",
  });
  expect(afterReset?.stateJson).not.toContain(secretTask);

  const cmdParams = buildCommandTestParams("/continuations", baseCommandTestConfig);
  cmdParams.sessionKey = parentKey;
  cmdParams.agentId = "main";
  cmdParams.command.senderIsOwner = true;
  const listing = (await handleContinuationsCommand(cmdParams, true))?.reply?.text ?? "";
  expect(listing).toContain(delegate.recordId);
  expect(listing).toContain("held: interrupted notice suppressed");
  expect(listing).not.toContain(secretTask);
});

it("requeueing a pre-dispatch initialize failure clears stale claim occurrence so the next claim captures the fresh occurrence", async () => {
  const { requeuePendingDelegate } =
    await import("../../../auto-reply/continuation/delegate-store.js");
  await writeSession(parentKey, "parent", "r1-attempt-1");
  await enqueuePendingDelegate(parentKey, { task: "requeue-fresh-occurrence-task" });
  const [firstClaim] = await consumePendingDelegates(parentKey);
  expect(firstClaim?.claimedRequesterOccurrence).toEqual({
    sessionId: "parent",
    lifecycleRevision: "r1-attempt-1",
    ownerAbsent: true,
  });

  const requeued = await requeuePendingDelegate(
    firstClaim!,
    "Requeued after initialize failure",
    undefined,
    { failurePhase: "initialize" },
  );
  expect(requeued).toBe(true);

  await writeSession(parentKey, "parent", "r2-attempt-2");
  const [secondClaim] = await consumePendingDelegates(parentKey);
  expect(secondClaim?.claimedRequesterOccurrence).toEqual({
    sessionId: "parent",
    lifecycleRevision: "r2-attempt-2",
    ownerAbsent: true,
  });
});

it.each(["chat", "rpc"] as const)(
  "%s reset of an intermediate node delivers every result and the wake to its successor, redoing nothing",
  async (boundary) => {
    // The node under reset sits mid-tree: its admitted "ladder" child already ran and has a child
    // of its own; a delayed branch and a continue_work are still queued.
    await writeSession(parentKey, "parent", "before-reset");
    await addChild("ladder", true);
    await addChild("grandchild", true, childKey("ladder"));
    const branch = await enqueuePendingDelegate(parentKey, {
      task: "delayed branch of the forest",
      delayMs: 400,
    });
    const work = await electWork("forest wake", 1_200);

    await reset(boundary);

    expect(resolveSubagentDisplayStatus(subagentRuns.get("ladder")!)).toBe(WAITING);
    expect(subagentRuns.get("ladder")?.continuationResetRetention?.state).toBe("adopted");
    expect(resolveSubagentDisplayStatus(subagentRuns.get("grandchild")!)).toBe(WAITING);
    // The grandchild reports to the ladder child; the ladder child reports to the successor.
    const grandResult = "grandchild result to the ladder";
    expect((await returnFrom("grandchild", grandResult, childKey("ladder"))).handled).toBe(true);
    const ladderResult = "ladder result to the successor";
    expect((await returnFrom("ladder", ladderResult)).handled).toBe(true);
    const [row] = await returnRows("ladder");
    expect(await replay(row!)).toBe("queued");
    expect(await replay(row!)).toBe("queued");
    expect(queuedEvents(ladderResult)).toHaveLength(1);

    await vi.waitFor(
      async () => {
        expect(spawnsFor("delayed branch of the forest")).toHaveLength(1);
        expect(wakesFor("forest wake")).toHaveLength(1);
        expect(await readRecord(branch.recordId)).toMatchObject({ status: "succeeded" });
        expect(await readRecord(work.recordId)).toMatchObject({ status: "succeeded" });
      },
      { timeout: SETTLE_MS },
    );
    expect(await releasedAt(work.recordId)).toBeGreaterThanOrEqual(work.dueAt);
    // Finished work is not redone: no admitted run is spawned again, and the ladder's result
    // reached the successor once (above).
    expect(doubles.spawns.map((spawn) => spawn.task)).toEqual([
      expect.stringContaining("delayed branch of the forest"),
    ]);
  },
);

it("a reset followed by delete and recreation never delivers the kept work to the new occupant", async () => {
  // The main session cannot be deleted; a direct session can.
  const sessionKey = "agent:main:telegram:default:direct:forest-owner";
  await writeSession(sessionKey, "parent", "before-reset");
  const delegate = await enqueuePendingDelegate(sessionKey, {
    task: "branch for the deleted owner",
    delayMs: 600,
  });
  const work = await electWork("wake for the deleted owner", 900, sessionKey);
  await addChild("routed", true, sessionKey);
  await reset("rpc", sessionKey);
  expect(await readRecord(delegate.recordId)).toMatchObject({ status: "queued" });
  expect(await readRecord(work.recordId)).toMatchObject({ status: "queued" });
  expect(subagentRuns.get("routed")?.continuationResetRetention?.state).toBe("adopted");

  const deletion = adminCall({ key: sessionKey });
  await sessionDeleteHandlers["sessions.delete"]!(deletion.request);
  expect(deletion.respond).toHaveBeenCalledWith(true, expect.anything(), undefined);
  await writeSession(sessionKey, "new-occupant", "new-occupant-revision");

  expect(await readRecord(delegate.recordId)).toMatchObject({ status: "cancelled" });
  expect(await readRecord(work.recordId)).toMatchObject({ status: "cancelled" });
  await delay(1_500);
  expect(spawnsFor("branch for the deleted owner")).toHaveLength(0);
  expect(wakesFor("wake for the deleted owner")).toHaveLength(0);
  // The admitted child's return was bound to the old owner's recipient authority, which the
  // delete advanced: the new occupant never receives it.
  const late = "late result for the old owner";
  await returnFrom("routed", late, sessionKey);
  for (const row of await returnRows("routed")) {
    expect(await drain(row)).not.toBe("recovered");
  }
  expect(queuedEvents(late, sessionKey)).toEqual([]);
});

it("routine same-owner compaction rotation mid-delegate delivers child result once to continuing head and keeps tree intact (ROUND 5 a)", async () => {
  await writeSession(parentKey, "parent-before-compact", "rev-compact-1");
  await addChild("compact-branch", true);
  const queued = await enqueuePendingDelegate(parentKey, {
    task: "queued sibling across compaction",
    delayMs: 250,
  });

  // Same-owner compaction rotation: sessionId advances on the same owner key without /reset or handover.
  await writeSession(parentKey, "parent-after-compact", "rev-compact-1");

  const result = "compact-branch result to continuing head";
  expect((await returnFrom("compact-branch", result)).handled).toBe(true);
  const rows = await returnRows("compact-branch");
  expect(rows).toHaveLength(1);
  expect(await replay(rows[0]!)).toBe("queued");
  expect(await replay(rows[0]!)).toBe("queued");
  expect(queuedEvents(result)).toHaveLength(1);
  expect(await readRecord(queued.recordId)).toMatchObject({ status: "queued" });
});

it("losing one child in a delegate tree leaves surviving siblings and grandchildren completing positively to their continuing owners (ROUND 5 c)", async () => {
  await writeSession(parentKey, "parent-tree", "rev-tree-1");
  await addChild("lost-branch", true);
  await addChild("surviving-branch", true);
  await addChild("surviving-grandchild", true, childKey("surviving-branch"));

  // Lose one child node in the tree.
  subagentRuns.delete("lost-branch");

  // Surviving branches must still complete and deliver positively to their continuing owners.
  const grandResult = "grandchild positive completion";
  expect(
    (await returnFrom("surviving-grandchild", grandResult, childKey("surviving-branch"))).handled,
  ).toBe(true);
  const siblingResult = "surviving sibling positive completion";
  expect((await returnFrom("surviving-branch", siblingResult)).handled).toBe(true);
  const [row] = await returnRows("surviving-branch");
  expect(row).toBeDefined();
  expect(await replay(row!)).toBe("queued");
  expect(queuedEvents(siblingResult)).toHaveLength(1);
});

it("a requester occurrence swap racing notice settlement rolls back the transaction atomically without clearing terminalNoticePending or enqueueing a row (ROUND 5 atomic settlement)", async () => {
  const { settleContinuationNotice, updateContinuationRecords } =
    await import("../../../auto-reply/continuation/custody/custody-store.js");
  const { buildContinuationSpawnInterruptedNotice } =
    await import("../../../auto-reply/continuation/custody/spawn-interrupted-notice.js");
  const { loadPendingSessionDeliveries, prepareSessionDeliveryEnqueue } =
    await import("../../../infra/session-delivery-queue-storage.js");
  const { captureContinuationQueueContext } =
    await import("../../../auto-reply/continuation/queue-context.js");

  await writeSession(parentKey, "parent-race-r1", "rev-race-1");
  const delegate = await enqueuePendingDelegate(parentKey, { task: "racing-settlement-task" });
  expect(await consumePendingDelegates(parentKey)).toHaveLength(1);
  const current = (await readRecord(delegate.recordId))!;
  const updated = await updateContinuationRecords(
    [
      {
        recordId: current.recordId,
        ownerSessionKey: parentKey,
        expectedRevision: current.revision,
        patch: {
          status: "failed",
          phase: "Delegate spawn interrupted before admission could be proven",
          failureReason: "spawn-interrupted",
          terminalNoticePending: "delegate-spawn-interrupted",
        },
      },
    ],
    { now: Date.now() },
  );
  expect(updated.outcome).toBe("applied");

  const failedRow = (await readRecord(delegate.recordId))!;
  const notice = buildContinuationSpawnInterruptedNotice({
    sessionKey: parentKey,
    source: { kind: "record", recordId: delegate.recordId, childRunIds: [] },
    task: "racing-settlement-task",
  });
  const { bound } = prepareSessionDeliveryEnqueue(notice, Date.now());

  // Simulate an occurrence swap racing right before SQLite COMMIT inside settleContinuationNotice.
  await expect(
    settleContinuationNotice(
      {
        recordId: failedRow.recordId,
        ownerSessionKey: parentKey,
        expectedRevision: failedRow.revision,
        notice: bound,
        now: Date.now(),
      },
      {
        assertBeforeCommit: () => {
          throw new Error("simulated occurrence swap before commit");
        },
      },
    ),
  ).rejects.toThrow("simulated occurrence swap before commit");

  // Both the obligation clear AND the queue insert must have rolled back together.
  expect(await readRecord(delegate.recordId)).toMatchObject({
    status: "failed",
    terminalNoticePending: "delegate-spawn-interrupted",
  });
  const pending = await loadPendingSessionDeliveries(captureContinuationQueueContext());
  expect(
    pending.filter(
      (entry) =>
        entry.idempotencyKey === `continuation-spawn-interrupted:record:${delegate.recordId}`,
    ),
  ).toHaveLength(0);
});
