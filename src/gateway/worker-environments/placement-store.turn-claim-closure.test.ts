import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { enableNodeSqliteKyselyStatementCache } from "../../infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import { admitSqliteSchema } from "../../infra/sqlite-schema-facts.js";
import { onSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import {
  openOpenClawStateDatabase,
  type OpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { readWorkerSessionPlacementProjectionInDatabase } from "./placement-read-projection.js";
import { placementTurnOwner, type WorkerSessionPlacementIdentity } from "./placement-record.js";
import {
  createWorkerSessionPlacementStore,
  type WorkerSessionPlacementStore,
} from "./placement-store.js";
import { advancePlacementFixtureToActive } from "./placement-test-fixtures.js";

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
