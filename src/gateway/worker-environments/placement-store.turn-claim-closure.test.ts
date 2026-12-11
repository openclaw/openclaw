import path from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { createExecutionIdentityAdmissionToken } from "../../audit/execution-identity-admission.js";
import {
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import {
  applyAssistantDeliveryDirectives,
  type PrepareAssistantTranscriptMessage,
} from "../../config/sessions/transcript-assistant-delivery.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
  rotateAgentRunRegistryLifecycleGeneration,
} from "../../infra/agent-run-registry.js";
import { enableNodeSqliteKyselyStatementCache } from "../../infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import { admitSqliteSchema } from "../../infra/sqlite-schema-facts.js";
import { tryBeginGatewayRootWorkAdmission } from "../../process/gateway-work-admission.js";
import { onSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import { onSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import {
  openOpenClawStateDatabase,
  type OpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { projectSessionMessagePayload } from "../session-transcript-message.js";
import type { WorkerConnectionIdentity } from "./connection-identity.js";
import { createWorkerConnectionIdentity } from "./connection-identity.test-support.js";
import { readWorkerSessionPlacementProjectionInDatabase } from "./placement-read-projection.js";
import { placementTurnOwner, type WorkerSessionPlacementIdentity } from "./placement-record.js";
import {
  createWorkerSessionPlacementStore,
  type WorkerSessionPlacementStore,
} from "./placement-store.js";
import { advancePlacementFixtureToActive } from "./placement-test-fixtures.js";
import {
  bindWorkerTurnOwner,
  captureWorkerTurnFinishing,
  acknowledgeWorkerTurnFinishing,
  getWorkerTurnExecutionIdentityCapability,
  runWorkerTurnAdmissionContinuation,
} from "./placement-turn-claim-events.js";
import { createWorkerSessionPlacementGate } from "./placement-worker-gate.js";
import { createWorkerTranscriptCommitStore } from "./transcript-commit-ledger.js";
import { createWorkerTranscriptCommitter } from "./transcript-commit.js";

const SESSION: WorkerSessionPlacementIdentity = {
  sessionId: "session-placement-claim-close",
  agentId: "main",
  sessionKey: "agent:main:placement-claim-close",
};

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-placement-claim-");
let root: string;
let database: OpenClawStateDatabase;
let store: WorkerSessionPlacementStore;

beforeEach(async () => {
  root = sessionDirs.make();
  database = openOpenClawStateDatabase({ env: { OPENCLAW_STATE_DIR: root } });
  store = createWorkerSessionPlacementStore({ database });
});

afterEach(async () => {
  await closeStateDatabaseForTest();
});

function advanceToActive(executionMode: "worker-turn" | "remote-exec" = "worker-turn") {
  return advancePlacementFixtureToActive(store, database, { ...SESSION, executionMode });
}

it("rejects an unbounded claim wait when its signal is already aborted", async () => {
  const active = await advanceToActive();
  const claim = await store.claimTurn({
    ...SESSION,
    owner: placementTurnOwner(active),
    claimId: "claim-aborted-wait",
    runId: "run-aborted-wait",
  });
  const controller = new AbortController();
  controller.abort();

  await expect(
    store.waitForTurnClaimRelease(SESSION.sessionId, { signal: controller.signal }),
  ).rejects.toThrow(`Turn claim wait aborted for session ${SESSION.sessionId}`);
  expect(store.validateTurnClaim(claim)).toBe(true);
});

it("projects worker-turn workspace reconciliation at its owned boundary", async () => {
  const active = await advanceToActive();
  const claim = await store.claimTurn({
    ...SESSION,
    owner: placementTurnOwner(active),
    claimId: "workspace-result-worker-turn",
    runId: "run-worker-turn",
  });
  await store.markWorkspaceResultPending(claim);

  const readReconciling = async () =>
    (await store.readProjection([active.sessionId])).workspaceResultReconcilingSessionIds;
  expect((await readReconciling()).has(active.sessionId)).toBe(true);
  const stagedResultRef = `refs/openclaw/worker-results/${claim.claimId}`;
  await store.recordStagedWorkspaceResult(claim, stagedResultRef);
  expect(await readReconciling()).toEqual(new Set([active.sessionId]));
  store.recordWorkspaceResultConflict(claim, { paths: ["conflict.txt"], stagedResultRef });
  const conflicted = await store.readProjection([active.sessionId]);
  expect(conflicted.placements.get(active.sessionId)).toMatchObject({
    workspaceResultConflict: { paths: ["conflict.txt"], stagedResultRef, totalCount: 1 },
  });
  expect(conflicted.workspaceResultReconcilingSessionIds.has(active.sessionId)).toBe(true);
  store.recordWorkspaceResultConflict(claim, undefined);
  expect(
    (await store.readProjection([active.sessionId])).placements.get(active.sessionId),
  ).not.toHaveProperty("workspaceResultConflict");
  const published: unknown[] = [];
  const unsubscribe = onSessionLifecycleEvent((event) => {
    if (event.sessionKey === active.sessionKey) {
      published.push({
        event,
        placement: store.get(active.sessionId),
        resultCurrent: store.validateWorkspaceResultClaim(claim),
      });
    }
  });
  try {
    await store.acceptWorkspaceResult(claim);
    expect(published).toEqual([]);
    await store.completeWorkspaceResultAndReleaseTurn(claim);
    expect(published).toEqual([
      {
        event: {
          sessionKey: active.sessionKey,
          agentId: active.agentId,
          reason: "placement",
          scope: "runtime",
        },
        placement: expect.objectContaining({ state: "active", turnClaim: null }),
        resultCurrent: false,
      },
    ]);
    expect(
      (await store.readProjection([active.sessionId])).workspaceResultReconcilingSessionIds.has(
        active.sessionId,
      ),
    ).toBe(false);
  } finally {
    unsubscribe();
  }
});

it("batches placement facts in one statement per chunk and keeps the snapshot across a peer commit", async () => {
  const active = await advanceToActive();
  const claim = await store.claimTurn({
    ...SESSION,
    owner: placementTurnOwner(active),
    claimId: "projection-peer-claim",
    runId: "projection-peer-run",
  });
  await store.markWorkspaceResultPending(claim);

  database.db.exec("PRAGMA journal_mode = WAL");
  const peer = new DatabaseSync(database.path);
  const reader = openNodeSqliteDatabase(database.path, { readOnly: true });
  admitSqliteSchema(reader);
  enableNodeSqliteKyselyStatementCache(reader);
  const prepare = reader.prepare.bind(reader);
  const projectionStatements = new WeakMap<StatementSync, boolean>();
  const prepared = vi.spyOn(reader, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql);
    if (
      /^select\b/i.test(sql) &&
      /\bworker_(?:session_placements|workspace_pending_results|workspace_reconciliations|session_placement_moves|environments)\b/i.test(
        sql,
      )
    ) {
      projectionStatements.set(statement, /\bworker_workspace_pending_results\b/i.test(sql));
    }
    return statement;
  });
  // The cache admits on second use; the measured reads exercise retained statements.
  for (let warmup = 0; warmup < 2; warmup++) {
    readWorkerSessionPlacementProjectionInDatabase(reader, [active.sessionId], []);
  }
  const recoveryError = "Peer placement failure";
  let peerCommits = 0;
  let pendingExecutions = 0;
  let projectionExecutions = 0;
  let changedRows: number | bigint = 0;
  const executionSpies = (["all", "get", "iterate"] as const).map((method) => {
    const original = StatementSync.prototype[method];
    return vi.spyOn(StatementSync.prototype, method).mockImplementation(
      new Proxy(original, {
        apply(target, receiver: StatementSync, args) {
          if (projectionStatements.has(receiver)) {
            projectionExecutions++;
            // Intercept execution, including cached reuse, after the first chunk fixes the snapshot.
            if (projectionStatements.get(receiver) && ++pendingExecutions === 2) {
              peerCommits++;
              const updatedAtMs = Date.now();
              peer.exec("BEGIN IMMEDIATE");
              changedRows = peer
                .prepare(
                  `UPDATE worker_session_placements
                   SET state = 'failed', transition_generation = ?, recovery_error = ?,
                       terminal_reason = ?, terminal_at_ms = ?, turn_claim_owner = NULL,
                       turn_claim_id = NULL, turn_claim_run_id = NULL, turn_claim_generation = NULL,
                       turn_claim_owner_epoch = NULL, updated_at_ms = ?, state_changed_at_ms = ?
                   WHERE session_id = ? AND state = 'active' AND transition_generation = ?
                     AND turn_claim_owner = 'worker' AND turn_claim_id = ? AND turn_claim_run_id = ?`,
                )
                .run(
                  active.generation + 1,
                  recoveryError,
                  recoveryError,
                  updatedAtMs,
                  updatedAtMs,
                  updatedAtMs,
                  active.sessionId,
                  active.generation,
                  claim.claimId,
                  claim.runId,
                ).changes;
              peer
                .prepare("DELETE FROM worker_workspace_pending_results WHERE session_id = ?")
                .run(active.sessionId);
              peer.exec("COMMIT");
            }
          }
          return Reflect.apply(target, receiver, args);
        },
      }),
    );
  });
  try {
    expect(
      (await store.readProjection([active.sessionId])).workspaceResultReconcilingSessionIds.has(
        active.sessionId,
      ),
    ).toBe(true);
    const facts = readWorkerSessionPlacementProjectionInDatabase(
      reader,
      [
        active.sessionId,
        ...Array.from({ length: 249 }, (_, index) => `missing-${index}`),
        active.sessionId,
      ],
      [],
    ).projection;
    expect(peerCommits).toBe(1);
    expect(changedRows).toBe(1);
    expect(facts.placements.get(active.sessionId)).toMatchObject({
      state: "active",
      generation: active.generation,
    });
    expect(facts.workspaceResultReconcilingSessionIds.has(active.sessionId)).toBe(true);
    expect(projectionExecutions).toBe(2);
    const current = await store.readProjection([active.sessionId]);
    expect(current.placements.get(active.sessionId)).toMatchObject({
      state: "failed",
      generation: active.generation + 1,
      recoveryError,
      turnClaim: null,
    });
    expect(current.workspaceResultReconcilingSessionIds.has(active.sessionId)).toBe(false);
  } finally {
    prepared.mockRestore();
    executionSpies.forEach((spy) => spy.mockRestore());
    reader.close();
    peer.close();
  }
});

async function bindFinishingOwner() {
  const active = await advanceToActive();
  const claim = await store.claimTurn({
    ...SESSION,
    owner: placementTurnOwner(active),
    claimId: "claim-finishing",
    runId: "run-finishing",
  });
  const instance = createOperationalRunInstanceRef(claim.runId);
  const authority = claimAgentRunDelegatedAuthority(instance);
  const abort = new AbortController();
  const bind = () =>
    bindWorkerTurnOwner(
      store,
      claim,
      undefined,
      instance,
      { ...SESSION, storePath: path.join(root, "sessions.json") },
      () => abort.signal.throwIfAborted(),
    );
  const { takeFinishingOutcome: take, captureFinishingOutcome: capture } = await bind();
  const identity: WorkerConnectionIdentity = createWorkerConnectionIdentity(claim, {
    environmentId: active.environmentId,
    credentialHash: "finishing-credential-hash",
    ownerEpoch: active.activeOwnerEpoch,
    credentialExpiresAtMs: Date.now() + 60_000,
  });
  const request = {
    runEpoch: identity.ownerEpoch,
    lastAckedSeq: 0,
    seq: 2,
    runId: claim.runId,
    event: {
      kind: "lifecycle" as const,
      payload: {
        phase: "finishing" as const,
        endedAt: 2,
        stopReason: "error",
        error: "native close failed",
        replayInvalid: true as const,
      },
    },
  };
  const close = async () => {
    if (store.validateTurnClaim(claim)) {
      await store.releaseTurn(claim);
    }
    releaseAgentRunDelegatedAuthority(authority);
  };
  return { abort, bind, take, capture, identity, request, close };
}

it.each([false, true])(
  "consumes finishing only under its current ACK (credential replaced: %s)",
  async (replaced) => {
    const h = await bindFinishingOwner();
    try {
      const record = captureWorkerTurnFinishing(h.identity, h.request);
      expect(record).toBeTypeOf("function");
      record?.();
      expect(h.take(h.identity.credentialHash)).toBeUndefined();
      acknowledgeWorkerTurnFinishing(h.identity, 1, () => true);
      expect(h.take(h.identity.credentialHash)).toBeUndefined();
      acknowledgeWorkerTurnFinishing(
        { ...h.identity, credentialHash: "other-process" },
        2,
        () => true,
      );
      expect(h.take(h.identity.credentialHash)).toBeUndefined();
      let credentialCurrent = true;
      acknowledgeWorkerTurnFinishing(h.identity, 2, () => credentialCurrent);
      expect(h.take("other-process")).toBeUndefined();
      credentialCurrent = !replaced;
      expect(h.take(h.identity.credentialHash)).toEqual(
        replaced ? undefined : { error: "native close failed", replayInvalid: true },
      );
      expect(h.take(h.identity.credentialHash)).toBeUndefined();
    } finally {
      await h.close();
    }
  },
);

it.each(["before ACK", "after ACK", "credential replaced"] as const)(
  "retains only acknowledged finishing facts for result settlement: %s",
  async (closure) => {
    const h = await bindFinishingOwner();
    try {
      const captured = h.capture(h.identity.credentialHash);
      captureWorkerTurnFinishing(h.identity, h.request)?.();
      let credentialCurrent = true;
      if (closure === "before ACK") {
        h.abort.abort(new Error("turn cancelled before ACK"));
      }
      acknowledgeWorkerTurnFinishing(h.identity, 2, () => credentialCurrent);
      credentialCurrent = closure !== "credential replaced";
      h.abort.abort(new Error("execution ended after ACK"));
      expect(() => h.capture(h.identity.credentialHash)).toThrow();
      expect(() => h.take(h.identity.credentialHash)).toThrow();
      expect(captured()).toEqual(
        closure === "after ACK" ? { error: "native close failed", replayInvalid: true } : undefined,
      );
      expect(captured()).toBeUndefined();
    } finally {
      await h.close();
    }
  },
);

it.each(["abort", "lifecycle", "same-claim replacement"] as const)(
  "rejects retained finishing readers and delayed events after %s closure",
  async (closure) => {
    const h = await bindFinishingOwner();
    try {
      const record = captureWorkerTurnFinishing(h.identity, h.request);
      expect(record).toBeTypeOf("function");
      record?.();
      acknowledgeWorkerTurnFinishing(h.identity, 2, () => true);
      let replacement: typeof h.take | undefined;
      if (closure === "abort") {
        h.abort.abort(new Error("turn cancelled"));
      } else if (closure === "lifecycle") {
        rotateAgentRunRegistryLifecycleGeneration();
      } else {
        replacement = (await h.bind()).takeFinishingOutcome;
      }
      record?.();
      acknowledgeWorkerTurnFinishing(h.identity, 2, () => true);
      expect(() => h.take(h.identity.credentialHash)).toThrow();
      if (replacement) {
        expect(replacement(h.identity.credentialHash)).toBeUndefined();
        captureWorkerTurnFinishing(h.identity, h.request)?.();
        acknowledgeWorkerTurnFinishing(h.identity, 2, () => true);
        expect(replacement(h.identity.credentialHash)).toEqual({
          error: "native close failed",
          replayInvalid: true,
        });
      }
    } finally {
      await h.close();
    }
  },
);

it.each(["environment", "request run"] as const)(
  "does not retain finishing from a mismatched %s binding",
  async (field) => {
    const h = await bindFinishingOwner();
    try {
      const identity = { ...h.identity };
      const request = { ...h.request };
      if (field === "environment") {
        identity.environmentId = "other-environment";
      } else {
        request.runId = "other-run";
      }
      expect(captureWorkerTurnFinishing(identity, request)).toBeUndefined();
      acknowledgeWorkerTurnFinishing(identity, 2, () => true);
      expect(h.take(h.identity.credentialHash)).toBeUndefined();
    } finally {
      await h.close();
    }
  },
);

it("fences the exact local claim when reconciliation starts", async () => {
  const closed = vi.fn();
  const unregister = store.registerTurnClaimClosedHandler(closed);
  const active = await advanceToActive("remote-exec");
  const claim = await store.claimTurn({
    ...SESSION,
    owner: placementTurnOwner(active),
    claimId: "claim-reconcile-local",
    runId: "run-reconcile-local",
  });
  const draining = await store.startDrain({
    sessionId: active.sessionId,
    environmentId: active.environmentId,
    ownerEpoch: active.activeOwnerEpoch,
    expectedGeneration: active.generation,
  });
  const reconcileInput = {
    sessionId: active.sessionId,
    environmentId: active.environmentId,
    ownerEpoch: active.activeOwnerEpoch,
    expectedGeneration: draining.generation,
  };

  await expect(
    store.startReconcile({ ...reconcileInput, ownerEpoch: active.activeOwnerEpoch + 1 }),
  ).rejects.toThrow("Cannot reconcile stale worker placement");
  expect(store.get(active.sessionId)).toMatchObject({
    state: "draining",
    turnClaim: { claimId: claim.claimId, owner: "local" },
  });
  expect(closed).not.toHaveBeenCalled();

  const authorizedReconcileInput = { ...reconcileInput, forceLocalClaim: true as const };
  const preserved = store.get(active.sessionId);
  await expect(store.startReconcile(reconcileInput)).rejects.toThrow("local turn is active");
  expect(store.get(active.sessionId)).toEqual(preserved);
  expect(store.validateTurnClaim(claim)).toBe(true);
  expect(closed).not.toHaveBeenCalled();

  expect(await store.startReconcile(authorizedReconcileInput)).toMatchObject({
    state: "reconciling",
    turnClaim: null,
  });
  expect(store.validateTurnClaim(claim)).toBe(false);
  expect(closed).toHaveBeenCalledExactlyOnceWith(claim);
  await expect(store.startReconcile(authorizedReconcileInput)).rejects.toThrow(
    "Cannot reconcile stale worker placement",
  );
  await expect(store.releaseTurn(claim)).rejects.toThrow("turn claim changed before release");
  expect(closed).toHaveBeenCalledOnce();
  unregister();
});

it("rejects retained worker lineage capabilities after either owner closes", async () => {
  const active = await advanceToActive();
  const owner = {
    kind: "worker" as const,
    environmentId: active.environmentId,
    ownerEpoch: active.activeOwnerEpoch,
  };
  const placementClosedClaim = await store.claimTurn({
    ...SESSION,
    owner,
    claimId: "claim-placement-close",
    runId: "run-placement-close",
  });
  const placementClosedRun = createOperationalRunInstanceRef(placementClosedClaim.runId);
  const placementClosedAuthority = claimAgentRunDelegatedAuthority(placementClosedRun);
  await bindWorkerTurnOwner(
    store,
    placementClosedClaim,
    createExecutionIdentityAdmissionToken(placementClosedClaim.runId),
    placementClosedRun,
    { ...SESSION, storePath: path.join(root, "sessions.json") },
    () => {},
  );
  const placementCapability = getWorkerTurnExecutionIdentityCapability(store, placementClosedClaim);
  const placementGate = createWorkerSessionPlacementGate(store);
  if (!placementCapability) {
    throw new Error("expected placement-bound lineage capability");
  }
  let placementReceiptAuthority: (() => void) | undefined;
  const sql = observeHostDataSql();
  try {
    const calibration = database.db.prepare("SELECT 1");
    database.db.exec("SELECT 1");
    calibration.get();
    calibration.all();
    calibration.run();
    expect([...calibration.iterate()]).toHaveLength(1);
    for (const call of sql.calls) {
      expect(call).toHaveBeenCalled();
      call.mockClear();
    }
    expect(getWorkerTurnExecutionIdentityCapability(store, placementClosedClaim)).toBe(
      placementCapability,
    );
    expect(placementGate.validateWorkerTurn(placementClosedClaim)).toBe(true);
    await placementCapability.run((identity) => {
      placementReceiptAuthority = identity.receiptAuthority;
      identity.receiptAuthority();
    });
    expect(sql.calls.map((call) => call.mock.calls.length)).toEqual([0, 0, 0, 0, 0, 0]);
  } finally {
    sql.restore();
  }
  await store.releaseTurn(placementClosedClaim);
  expect(placementGate.validateWorkerTurn(placementClosedClaim)).toBe(false);
  expect(() => placementReceiptAuthority?.()).toThrow("worker turn ended");
  await expect(placementCapability.run(async () => "stale")).rejects.toThrow("worker turn ended");
  releaseAgentRunDelegatedAuthority(placementClosedAuthority);

  const runClosedClaim = await store.claimTurn({
    ...SESSION,
    owner,
    claimId: "claim-run-close",
    runId: "run-run-close",
  });
  const runClosedOperational = createOperationalRunInstanceRef(runClosedClaim.runId);
  const runClosedAuthority = claimAgentRunDelegatedAuthority(runClosedOperational);
  await bindWorkerTurnOwner(
    store,
    runClosedClaim,
    createExecutionIdentityAdmissionToken(runClosedClaim.runId),
    runClosedOperational,
    { ...SESSION, storePath: path.join(root, "sessions.json") },
    () => {},
  );
  const runCapability = getWorkerTurnExecutionIdentityCapability(store, runClosedClaim);
  if (!runCapability) {
    throw new Error("expected run-bound lineage capability");
  }
  await expect(
    runCapability.run(async () => {
      await Promise.resolve();
      releaseAgentRunDelegatedAuthority(runClosedAuthority);
      return "closed-after-await";
    }),
  ).rejects.toThrow("worker turn ended");
  await store.releaseTurn(runClosedClaim);
});

it("lets an unaudited admitted worker complete the exact turn that closes its owners", async () => {
  const active = await advanceToActive();
  const claim = await store.claimTurn({
    ...SESSION,
    claimId: "claim-terminal-continuation",
    runId: "run-terminal-continuation",
    owner: {
      kind: "worker",
      environmentId: active.environmentId,
      ownerEpoch: active.activeOwnerEpoch,
    },
  });
  const operationalRunInstance = createOperationalRunInstanceRef(claim.runId);
  const delegatedAuthority = claimAgentRunDelegatedAuthority(operationalRunInstance);
  const rootAdmission = tryBeginGatewayRootWorkAdmission();
  if (!rootAdmission) {
    throw new Error("expected parent worker turn root admission");
  }
  try {
    await rootAdmission.run(async () =>
      bindWorkerTurnOwner(
        store,
        claim,
        undefined,
        operationalRunInstance,
        { ...SESSION, storePath: path.join(root, "sessions.json") },
        () => {},
      ),
    );
    await getWorkerTurnExecutionIdentityCapability(store, claim)?.run((owner) => {
      expect(owner.executionIdentityToken).toBeUndefined();
    });
    const identity: WorkerConnectionIdentity = createWorkerConnectionIdentity(claim, {
      environmentId: active.environmentId,
      credentialHash: "worker-terminal-continuation",
      ownerEpoch: active.activeOwnerEpoch,
      credentialExpiresAtMs: Date.now() + 60_000,
    });

    await expect(
      runWorkerTurnAdmissionContinuation(identity, async () => {
        await store.releaseTurn(claim);
        releaseAgentRunDelegatedAuthority(delegatedAuthority);
        return "completed";
      }),
    ).resolves.toBe("completed");
    expect(runWorkerTurnAdmissionContinuation(identity, async () => "stale")).toBeNull();
  } finally {
    releaseAgentRunDelegatedAuthority(delegatedAuthority);
    rootAdmission.release();
  }
});

it.each(["root admission", "wrong generation"] as const)(
  "prepares worker transcript publication only for its live owner: %s",
  async (scenario) => {
    const active = await advanceToActive();
    const claim = await store.claimTurn({
      ...SESSION,
      owner: placementTurnOwner(active),
      claimId: "claim-media-publication",
      runId: "run-media-publication",
    });
    const instance = createOperationalRunInstanceRef(claim.runId);
    const authority = claimAgentRunDelegatedAuthority(instance);
    const identity: WorkerConnectionIdentity = createWorkerConnectionIdentity(claim, {
      environmentId: active.environmentId,
      credentialHash: "worker-media-publication",
      ownerEpoch: active.activeOwnerEpoch,
      credentialExpiresAtMs: Date.now() + 60_000,
    });
    const text = "Prepared\nMEDIA:./owned.png\nMEDIA:./unowned.png";
    const prepareSpy = vi.fn();
    const prepare: PrepareAssistantTranscriptMessage = (message, sourceText) => {
      prepareSpy(message, sourceText);
      expect(sourceText).toBe(text);
      return applyAssistantDeliveryDirectives(message, { managedMediaUrls: ["./owned.png"] });
    };
    const admission =
      scenario === "root admission" ? tryBeginGatewayRootWorkAdmission() : undefined;
    const target = { ...SESSION, storePath: path.join(root, "sessions.json") };
    const published: unknown[] = [];
    const unsubscribe = onSessionTranscriptUpdate((update) => {
      if (update.sessionId === SESSION.sessionId) {
        published.push(
          projectSessionMessagePayload({
            ...update,
            message: update.message,
            sessionKey: SESSION.sessionKey,
          }).payload,
        );
      }
    });
    try {
      const bind = () =>
        bindWorkerTurnOwner(store, claim, undefined, instance, target, () => {}, prepare);
      if (scenario === "root admission") {
        if (!admission) {
          throw new Error("expected root admission");
        }
        await admission.run(async () => bind());
      } else {
        await bind();
      }
      if (scenario === "wrong generation") {
        identity.turnClaim = { ...claim, placementGeneration: claim.placementGeneration + 1 };
      }
      await upsertSessionEntryCore(target, { sessionId: SESSION.sessionId, updatedAt: 1 });
      const committer = createWorkerTranscriptCommitter({
        store: createWorkerTranscriptCommitStore({ database }),
      });
      const userText = "Keep this example\nMEDIA:./user.png";
      const result = await committer.commit({
        // This suite isolates projection from the RPC-owned persistence authority.
        assertCurrent: () => {},
        identity,
        sessionTarget: target,
        request: {
          runEpoch: identity.ownerEpoch,
          seq: 1,
          baseLeafId: null,
          messages: [
            { role: "user", content: [{ type: "text", text: userText }], timestamp: 1 },
            makeAgentAssistantMessage({ content: [{ type: "text", text }], timestamp: 2 }),
          ],
        },
      });
      expect(result.ok).toBe(true);
      expect(published).toHaveLength(2);
      expect(published[0]).toMatchObject({
        message: { content: [{ type: "text", text: userText }] },
      });
      const current = scenario === "root admission";
      expect(published[1]).toMatchObject({
        message: {
          content: [{ type: "text", text: current ? "Prepared\nMEDIA:./unowned.png" : text }],
        },
      });
      expect(prepareSpy).toHaveBeenCalledTimes(current ? 1 : 0);
      const rows = await loadTranscriptEvents(target);
      expect(rows.at(-1)).toMatchObject({
        message: {
          content: [{ type: "text", text }],
          ...(current ? { openclawDelivery: { mediaUrls: ["./owned.png"] } } : {}),
        },
      });
    } finally {
      unsubscribe();
      if (store.validateTurnClaim(claim)) {
        await store.releaseTurn(claim);
      }
      releaseAgentRunDelegatedAuthority(authority);
      admission?.release();
    }
  },
);

it("retains a successful worker recap only under the finishing ACK", async () => {
  const h = await bindFinishingOwner();
  try {
    const request = {
      ...h.request,
      event: {
        kind: "lifecycle" as const,
        payload: {
          phase: "finishing" as const,
          endedAt: 2,
          stopReason: "stop",
          terminalReply: { activityRecap: "Verified the repair. Approval remains pending." },
        },
      },
    };
    captureWorkerTurnFinishing(h.identity, request)?.();
    expect(h.take(h.identity.credentialHash)).toBeUndefined();
    acknowledgeWorkerTurnFinishing(h.identity, request.seq, () => true);
    expect(h.take("wrong-credential")).toBeUndefined();
    expect(h.take(h.identity.credentialHash)).toMatchObject({
      terminalReply: request.event.payload.terminalReply,
    });
    expect(h.take(h.identity.credentialHash)).toBeUndefined();
  } finally {
    await h.close();
  }
});
