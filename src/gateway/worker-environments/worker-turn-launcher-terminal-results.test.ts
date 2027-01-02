import assert from "node:assert/strict";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitForSessionRunEnd } from "../../sessions/session-controller.run-end.test-support.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { NodeWorkerWorkspaceTransferError } from "../../worker/node-workspace-transfer-protocol.js";
import { createGatewayWorkerPlacementReclaimBarriers } from "../server-worker-placement-reclaim.js";
import { resolveGatewaySessionStoreTargetInWorker } from "../session-utils-store-worker.js";
import { resolveCanonicalSessionEntryFromStoreKeys } from "../session-utils-store.js";
import { coordinateWorkerPlacementDispatch } from "./placement-dispatch-coordinator.js";
import {
  ACTIVE_PLACEMENT,
  LOCAL_PLACEMENT,
  REQUEST,
  createCoordinatorTestService,
} from "./placement-dispatch-coordinator.test-support.js";
import type { WorkerTunnelHandle } from "./tunnel-contract.js";
import { WorkerWorkspaceReconciliationError } from "./worker-turn-failure.js";
import { runIdentity } from "./worker-turn-launcher-flow.test-support.js";
import * as fx from "./worker-turn-launcher.test-support.js";

afterAll(closeStateDatabaseForTest);

describe("worker turn launcher terminal results", () => {
  beforeEach(fx.setupWorkerTurnLauncherTest);
  afterEach(() => fx.cleanupWorkerTurnLauncherTest({ reuseReadWorkers: true }));

  it("settles a failed remote-exec result while same-session Stop waits for its turn claim", async () => {
    await fx.seedActivePlacement();
    const entered = createDeferredCore();
    const released = createDeferredCore();
    const transferError = new NodeWorkerWorkspaceTransferError(
      "workspace-transfer-failed: gateway TLS fingerprint mismatch",
    );
    const tunnel = fx.createRemoteExecTunnel({
      reconcileWorkspace: vi
        .fn<WorkerTunnelHandle["reconcileWorkspace"]>(async () => {
          entered.resolve();
          await released.promise;
          throw transferError;
        })
        .mockImplementationOnce(fx.reconcileUnchangedLocalWorkspace),
    });
    const destroy = vi.fn(async () => fx.attachedEnvironment());
    const environments = fx.workerTurnEnvironments(tunnel, { destroy });
    const stopController = new AbortController();
    const claimWaitCleanup = new AbortController();
    const stopStarted = createDeferredCore();
    const targetedAdmission = createDeferredCore();
    const pendingAtRecovery: number[] = [];
    const targetRecovery = vi.fn(async () => {
      pendingAtRecovery.push((await fx.placements.listPendingWorkspaceResultsAsync()).length);
    });
    const stopCleanup = vi.fn(async () => ({
      ...LOCAL_PLACEMENT,
      sessionId: fx.SESSION_ID,
      sessionKey: fx.SESSION_KEY,
    }));
    const waitForClaim = fx.placements.waitForTurnClaimRelease;
    vi.spyOn(fx.placements, "waitForTurnClaimRelease").mockImplementation((sessionId, options) => {
      return waitForClaim(sessionId, { ...options, signal: claimWaitCleanup.signal });
    });
    const barriers = createGatewayWorkerPlacementReclaimBarriers({
      placements: fx.placements,
      loadSessionRuntime: async () => ({
        managedWorktrees: { findLiveByOwner: async () => undefined },
        resolveGatewaySessionStoreTargetInWorker: (params) =>
          resolveGatewaySessionStoreTargetInWorker({
            ...params,
            cfg: {
              ...params.cfg,
              session: { ...params.cfg.session, store: fx.sessionTarget.storePath },
            },
          }),
        resolveCanonicalSessionEntryFromStoreKeys,
      }),
      cancelSessionWork: async ({ assertCurrent }) => {
        assertCurrent();
        stopController.abort(new Error("Stop requested"));
        stopStarted.resolve();
      },
      revokeSessionAuthority: () => {},
    });
    const dispatch = coordinateWorkerPlacementDispatch(
      createCoordinatorTestService({
        dispatch: async (request) => ({ ...ACTIVE_PLACEMENT, ...request }),
        reclaim: async (request, authorize, beforeDrain, serialize, pendingOperations) =>
          barriers.runReclaimPreparation({
            ...request,
            authorize,
            beforeDrain,
            pendingOperations,
            run: async () => serialize!(stopCleanup),
          }),
        reconcileActive: async (_environmentId, admit) => {
          const pending = admit ? admit([fx.SESSION_ID], targetRecovery) : targetRecovery();
          targetedAdmission.resolve();
          await pending;
        },
      }),
      (_request, run) => run(),
    );
    const reconcileActivePlacement = vi.fn(dispatch.reconcileActive);
    const provider = fx.createWorkerSessionTurnPlacementProvider({
      environments,
      placements: fx.placements,
      reconcileActivePlacement,
    });

    const workerTurn = {
      ...fx.turn("run-reconcile-tunnel-loss"),
      abortSignal: stopController.signal,
    };
    const runLocal = vi.fn(fx.localReply("Remote work completed", 21));
    const running = provider
      .executeTurn(runIdentity(workerTurn.runId), workerTurn, runLocal)
      .catch((error: unknown) => error);
    await entered.promise;
    expect(runLocal).toHaveBeenCalledOnce();
    const stopping = dispatch
      .reclaim({ sessionId: fx.SESSION_ID, sessionKey: fx.SESSION_KEY, agentId: "main" })
      .catch((error: unknown) => error);
    try {
      await stopStarted.promise;
      expect(fx.placements.get(fx.SESSION_ID)?.turnClaim).not.toBeNull();
      expect(stopCleanup).not.toHaveBeenCalled();
      released.resolve();
      await targetedAdmission.promise;
      await dispatch.dispatch({ ...REQUEST, sessionId: "unrelated" });
      expect(targetRecovery).toHaveBeenCalledOnce();
      const failure = await running;
      expect(failure).toBeInstanceOf(WorkerWorkspaceReconciliationError);
      expect(failure).toMatchObject({ cause: transferError });
      await expect(stopping).resolves.toMatchObject({ state: "local", sessionId: fx.SESSION_ID });
      expect(stopCleanup).toHaveBeenCalledOnce();
    } finally {
      released.resolve();
      claimWaitCleanup.abort();
      await Promise.all([running, stopping]);
      await waitForSessionRunEnd(fx.SESSION_ID, null);
      workerTurn.preparedRunAdmission.close();
    }

    assert.deepEqual(pendingAtRecovery, [0]);
    expect(reconcileActivePlacement).toHaveBeenCalledWith(fx.ENVIRONMENT_ID);
    expect(fx.placements.get(fx.SESSION_ID)).toMatchObject({ state: "failed", turnClaim: null });
    expect(await fx.placements.listPendingWorkspaceResultsAsync()).toHaveLength(0);
    const branch = (await fx.openSessionManager()).getBranch();
    expect(branch.findLast((entry) => entry.type === "message")).toMatchObject({
      message: { role: "assistant", content: [{ type: "text", text: "Remote work completed" }] },
    });
    expect(destroy).not.toHaveBeenCalled();
  });
});
