import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, vi } from "vitest";
import { createCommandTest } from "../../../test/helpers/command-fixture.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
  type OpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import {
  type PlacementStore,
  REQUEST,
  seedActivePlacement,
} from "./placement-dispatch-test-fixtures.js";
import { createHarness } from "./placement-dispatch-test-harness.js";
import { makeClaimInput, WORKER_PROTOCOL_FEATURES } from "./placement-lifecycle.test-support.js";
import { placementTurnOwner } from "./placement-record.js";
import { createWorkerSessionPlacementStore } from "./placement-store.js";
import { placementTransition } from "./placement-suite.test-support.js";
import { createWorkerSessionPlacementGate } from "./placement-worker-gate.js";
import * as support from "./service.test-support.js";
import { createWorkerTunnelManager } from "./tunnel.js";
import { WorkerWorkspaceRemoteChangedError } from "./workspace-finalize.js";
import { prepareLocalWorkspaceReconciliation } from "./workspace-local-reconciliation.js";
import { sha256, workspaceManifest } from "./workspace-manifest-fixtures.test-support.js";
import { serializeWorkerWorkspaceManifest } from "./workspace-manifest.js";
import { gitInit, stagePendingWorkerWorkspaceResult } from "./workspace-recovery.test-support.js";
import { createWorkspaceResultJournal } from "./workspace-result-settlement.js";
import * as workspaceResults from "./workspace-result-staging.js";
import {
  applyStagedWorkerWorkspaceResult,
  cleanupWorkerWorkspaceResultRef,
  preparedWorkerWorkspaceResultRef,
  WORKER_INPUT_RESULT_SUFFIX,
  workerWorkspaceResultRef,
} from "./workspace-result-staging.js";

const it = createCommandTest();

describe("worker placement result recovery", () => {
  support.setupWorkerEnvironmentServiceSuite();
  let root: string;
  let database: OpenClawStateDatabase;
  let placementStore: PlacementStore;

  beforeEach(() => {
    root = support.testState.root;
    database = support.testState.stateDb;
    placementStore = createWorkerSessionPlacementStore({ database, now: () => 1_000 });
  });

  it.for(["failed capture", "crash after drain"] as const)(
    "recovers Stop before releasing the machine after %s and a Gateway restart",
    async (interruption, { command }) => {
      const workspacePath = path.join(root, "restart-stop-workspace");
      const initialized = await command.run("git", ["init", "--quiet", workspacePath], {
        timeout: 10_000,
      });
      expect(initialized.status).toBe(0);
      const original = await createHarness(database, placementStore, {
        workspacePath,
        reconcileFailureCount: 1,
      });
      const active = await original.service.dispatch(REQUEST);
      if (interruption === "failed capture") {
        await expect(original.service.reclaim(REQUEST)).rejects.toThrow("workspace conflict");
      } else {
        await placementStore.startDrain(placementTransition(active));
      }
      expect(placementStore.get(active.sessionId)).toMatchObject({
        state: "draining",
        turnClaim: null,
      });
      expect(await placementStore.listPendingWorkspaceResultsAsync()).toEqual([]);

      await closeStateDatabaseForTest();
      database = openOpenClawStateDatabase({ env: { OPENCLAW_STATE_DIR: root } });
      const restartedStore = createWorkerSessionPlacementStore({ database, now: () => 2_000 });
      const restarted = await createHarness(database, restartedStore, {
        workspacePath,
        reconcileFailureCount: 1,
      });
      restarted.markEnvironmentOwnerEpoch(active.activeOwnerEpoch);
      await restarted.service.reconcile("startup");

      expect(restarted.environments.destroy).not.toHaveBeenCalled();
      expect(restartedStore.get(active.sessionId)?.state).toBe("draining");
      expect(restarted.reportWorkspaceResultRecoveryFailure).toHaveBeenCalled();
      await restarted.service.reconcileActive();

      expect(restartedStore.get(active.sessionId)).toMatchObject({
        state: "reclaimed",
        turnClaim: null,
        workspaceBaseManifestRef: restarted.reconciledManifestRef,
      });
      expect(await restartedStore.listPendingWorkspaceResultsAsync()).toEqual([]);
      expect(restarted.environments.destroy).toHaveBeenCalledOnce();
      expect(restarted.log.indexOf("workspace:verify-local")).toBeLessThan(
        restarted.log.indexOf("teardown:destroy"),
      );
      console.info("[stop-restart-proof]", interruption, restarted.log.join(","));
    },
  );

  function stageWorkerResult(
    claim: Parameters<typeof stagePendingWorkerWorkspaceResult>[0]["claim"],
    workspacePath: string,
  ) {
    return stagePendingWorkerWorkspaceResult({
      store: placementStore,
      claim,
      workspacePath,
      base: "base\n",
      current: "worker\n",
    });
  }

  function readWorkspaceResult(workspacePath: string) {
    return fs.readFile(path.join(workspacePath, "result.txt"), "utf8");
  }

  function showWorkspaceRef(workspacePath: string, ref: string) {
    return runCommandWithTimeout(["git", "-C", workspacePath, "show-ref", "--verify", ref], {
      timeoutMs: 10_000,
    });
  }

  async function seedWorkerTurn(harness: Awaited<ReturnType<typeof createHarness>>) {
    const active = await harness.placements.seedActive(2);
    if (active.state !== "active") {
      throw new Error("active placement fixture was not active");
    }
    const claim = await placementStore.claimTurn(
      makeClaimInput(active, "staged-claim", "staged-run"),
    );
    return { active, claim };
  }

  async function recoverInterruptedResult(name: string, failingVerification: number) {
    const workspacePath = path.join(root, name);
    const payload = path.join(root, `${name}-payload`);
    await fs.mkdir(workspacePath);
    await fs.mkdir(payload);
    await gitInit(workspacePath);
    await fs.writeFile(path.join(workspacePath, "result.txt"), "base\n");
    await fs.writeFile(path.join(payload, "result.txt"), "worker\n");
    const baseRaw = serializeWorkerWorkspaceManifest(workspaceManifest({ "result.txt": "base\n" }));
    const current = workspaceManifest({ "result.txt": "worker\n" });
    const currentRaw = serializeWorkerWorkspaceManifest(current);
    const currentManifestRef = `sha256:${sha256(currentRaw)}`;
    const harness = await createHarness(database, placementStore, { workspacePath });
    const { active, claim } = await seedWorkerTurn(harness);
    harness.markEnvironmentOwnerEpoch(active.activeOwnerEpoch);
    harness.markEnvironmentNodeDeviceId("interrupted-worker-node");
    await placementStore.updateWorkspaceBaseManifest({
      claim,
      manifestRef: `sha256:${sha256(baseRaw)}`,
    });
    await placementStore.markWorkspaceResultPending(claim);
    await placementStore.handoffWorkspaceResultRecovery(claim);
    const tunnel = harness.tunnelHandle(active.activeOwnerEpoch);
    let verifications = 0;
    vi.mocked(tunnel.reconcileWorkspace).mockImplementation(async ({ source, ...request }) => {
      if (source.kind !== "local") {
        throw new Error("expected a local workspace source");
      }
      const prepare = await prepareLocalWorkspaceReconciliation({
        request: { ...source, localPath: source.path, ...request },
        hashMemo: new Map(),
      });
      return prepare({
        stagingRoot: payload,
        current,
        baseRaw,
        currentRaw,
        currentManifestRef,
        manifestRef: () => currentManifestRef,
        publishAcceptedManifest: async () => {},
        verifyStable: async () => {
          if (++verifications === failingVerification) {
            throw new WorkerWorkspaceRemoteChangedError(
              "Cloud workspace changed during final reconciliation",
            );
          }
        },
      });
    });
    vi.mocked(harness.environments.startTunnel).mockResolvedValue(tunnel);
    return { harness, active, tunnel, workspacePath };
  }

  it("recaptures a recovered result whose cloud workspace changed before local apply", async () => {
    const { harness, active, tunnel, workspacePath } = await recoverInterruptedResult(
      "changed-before-local-apply",
      2,
    );
    await harness.service.reconcileActive(active.environmentId);
    expect(tunnel.reconcileWorkspace).toHaveBeenCalledTimes(2);
    expect(harness.reportWorkspaceResultRecoveryFailure).not.toHaveBeenCalled();
    await expect(readWorkspaceResult(workspacePath)).resolves.toBe("worker\n");
    expect(await placementStore.listPendingWorkspaceResultsAsync()).toEqual([]);
    expect(harness.placements.current()).toMatchObject({ state: "active", turnClaim: null });
  });

  it("releases a queued follow-up after an interrupted turn's applied result fails its final fence", async () => {
    const { harness, active, tunnel, workspacePath } = await recoverInterruptedResult(
      "applied-before-final-fence",
      3,
    );
    const cleanup = new AbortController();
    const followUp = placementStore.waitForTurnClaimRelease(active.sessionId, {
      signal: cleanup.signal,
    });
    void followUp.catch(() => {});
    try {
      await harness.service.reconcileActive(active.environmentId);
      expect(tunnel.reconcileWorkspace).toHaveBeenCalledOnce();
      expect(harness.reportWorkspaceResultRecoveryFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: "Cloud workspace changed during final reconciliation" }),
      );
      await expect(readWorkspaceResult(workspacePath)).resolves.toBe("worker\n");
      await harness.service.reconcileActive(active.environmentId);
      expect(harness.placements.current()).toMatchObject({ state: "active", turnClaim: null });
      expect(await placementStore.listPendingWorkspaceResultsAsync()).toEqual([]);
      await followUp;
      const recovered = harness.placements.current();
      if (recovered?.state !== "active") {
        throw new Error("expected the recovered worker placement");
      }
      const next = await placementStore.claimTurn(makeClaimInput(recovered, "follow-up"));
      await placementStore.releaseTurn(next);
      expect(harness.reportWorkspaceResultRecoveryFailure).toHaveBeenCalledOnce();
      expect(harness.environments.destroy).not.toHaveBeenCalled();
    } finally {
      cleanup.abort();
      await followUp.catch(() => {});
    }
  });

  it("retires an oversized unapplied result while preserving its staged ref", async () => {
    const workspacePath = path.join(root, "rejected-staged-result");
    const harness = await createHarness(database, placementStore, { workspacePath });
    const { active, claim } = await seedWorkerTurn(harness);
    harness.markEnvironmentOwnerEpoch(active.activeOwnerEpoch);
    const staged = await stageWorkerResult(claim, workspacePath);
    await placementStore.handoffWorkspaceResultRecovery(claim);
    const refusal = Object.assign(
      new Error("Workspace result changes 65000 files (limit 50000)."),
      {
        code: "WORKSPACE_RESULT_LIMIT",
      },
    );
    const admission = vi
      .spyOn(workspaceResults, "applyStagedWorkerWorkspaceResult")
      .mockRejectedValueOnce(refusal);
    await harness.service.reconcile();
    admission.mockRestore();
    expect(harness.reportWorkspaceResultRecoveryFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.stringContaining("65000 files"),
      }),
    );
    expect(placementStore.get(active.sessionId)).toMatchObject({
      state: "failed",
      turnClaim: null,
      recoveryError: expect.stringContaining("65000 files"),
    });
    expect(await placementStore.listPendingWorkspaceResultsAsync()).toEqual([]);
    await harness.service.reconcile();
    await expect(readWorkspaceResult(workspacePath)).resolves.toBe("base\n");
    expect(
      await workspaceResults.hasWorkerWorkspaceResultRef({
        root: workspacePath,
        stagedResultRef: staged.stagedResultRef,
      }),
    ).toBe(true);
    expect(harness.reportWorkspaceResultRecoveryFailure).toHaveBeenCalledOnce();
  });

  it("applies a staged pending result without a tunnel and reclaims the worker", async () => {
    const workspacePath = path.join(root, "same-worker-staged-result");
    const priorConflictRef = "refs/openclaw/worker-results/prior-conflict";
    const prepareAcceptedWorkspacePublication = vi.fn(async () => {
      throw new Error("publication snapshot rejected");
    });
    const publishAcceptedWorkspace = vi.fn(async () => undefined);
    const harness = await createHarness(database, placementStore, {
      workspacePath,
      priorWorkspaceResultConflict: { paths: ["old.txt"], stagedResultRef: priorConflictRef },
      prepareAcceptedWorkspacePublication,
      publishAcceptedWorkspace,
    });
    const { active, claim } = await seedWorkerTurn(harness);
    harness.markEnvironmentOwnerEpoch(2);
    const staged = await stageWorkerResult(claim, workspacePath);
    expect(
      (
        await runCommandWithTimeout(
          ["git", "-C", workspacePath, "update-ref", priorConflictRef, staged.stagedResultRef],
          { timeoutMs: 10_000 },
        )
      ).code,
    ).toBe(0);
    await placementStore.handoffWorkspaceResultRecovery(claim);

    await harness.service.reconcile();

    await expect(readWorkspaceResult(workspacePath)).resolves.toBe("worker\n");
    expect(harness.placements.current()).toMatchObject({
      state: "reclaimed",
      turnClaim: null,
      workspaceBaseManifestRef: staged.currentManifestRef,
    });
    expect(await placementStore.listPendingWorkspaceResultsAsync()).toEqual([]);
    expect(harness.environments.startTunnel).not.toHaveBeenCalled();
    expect(harness.environments.destroy).toHaveBeenCalledWith(active.environmentId);
    expect(prepareAcceptedWorkspacePublication).toHaveBeenCalledWith(claim);
    expect(publishAcceptedWorkspace).toHaveBeenCalledWith(claim);
    expect((await showWorkspaceRef(workspacePath, staged.stagedResultRef)).code).not.toBe(0);
    expect(harness.reportWorkspaceResultConflict).toHaveBeenCalledWith({
      sessionId: REQUEST.sessionId,
      sessionKey: REQUEST.sessionKey,
      agentId: REQUEST.agentId,
      cleared: true,
    });
    expect((await showWorkspaceRef(workspacePath, priorConflictRef)).code).toBe(0);
  });

  it.each(["retained", "removed-before-restart"] as const)(
    "keeps an accepted result fenced until provider deletion succeeds (%s ref)",
    async (refState) => {
      const workspacePath = path.join(root, "accepted-result-cleanup");
      const publishAcceptedWorkspace = vi.fn(async () => undefined);
      const fixtureHarness = await createHarness(database, placementStore, { workspacePath });
      const fixtureStart = vi
        .mocked(fixtureHarness.environments.startTunnel)
        .getMockImplementation()!;
      const tunnels = createWorkerTunnelManager();
      let claim: Awaited<ReturnType<PlacementStore["claimTurn"]>> | undefined;
      vi.spyOn(tunnels, "start").mockImplementation(async (request) => ({
        ...(await fixtureStart(request)),
        reconcileWorkspace: async ({ source }) => {
          if (source.kind !== "local") {
            throw new Error("expected a local workspace source");
          }
          const owned = placementStore.get(REQUEST.sessionId);
          if (owned?.state !== "draining" || !owned.turnClaim) {
            throw new Error("reclaim fixture lost its claim");
          }
          claim = {
            sessionId: owned.sessionId,
            claimId: owned.turnClaim.claimId,
            runId: owned.turnClaim.runId,
            placementGeneration: owned.turnClaim.generation,
            owner: placementTurnOwner(owned),
          };
          const staged = await stageWorkerResult(claim, workspacePath);
          const applied = await applyStagedWorkerWorkspaceResult({
            root: workspacePath,
            stagedResultRef: staged.stagedResultRef,
            expectedBaseManifestRef: staged.baseManifestRef,
            journal: source.journal,
          });
          return {
            ...applied,
            verifyStable: async () => {},
            publishStagedResult: async () => {},
            discardPreparedStagedResult: async () => {},
            getAppliedWorkspaceResult: () => applied,
          };
        },
      }));
      const destroy = vi.fn(async (): Promise<void> => {
        throw new Error("provider deletion unavailable");
      });
      support.testState.prepareInstallation = async () => ({
        ...support.BUNDLE_ARTIFACT,
        protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
      });
      const environments = support.createService(support.createProvider({ destroy }), {
        tunnelManager: tunnels,
        placementStore: createWorkerSessionPlacementGate(placementStore),
      });
      const ready = await environments.createWithRequest({
        profileId: "development",
        idempotencyKey: "session-dispatch:session-1:1",
        executionMode: "remote-exec",
      });
      const attached = await environments.attachSession({
        environmentId: ready.environmentId,
        ownerEpoch: ready.ownerEpoch,
        sessionId: REQUEST.sessionId,
      });
      await seedActivePlacement(placementStore, {
        environmentId: ready.environmentId,
        ownerEpoch: attached.ownerEpoch,
        executionMode: "remote-exec",
      });
      fixtureHarness.markEnvironmentOwnerEpoch(attached.ownerEpoch);
      const harness = await createHarness(database, placementStore, {
        workspacePath,
        publishAcceptedWorkspace,
        environmentService: environments,
      });

      await expect(harness.service.reclaim(REQUEST)).rejects.toThrow(
        "provider deletion unavailable",
      );
      expect(environments.get(ready.environmentId)).toMatchObject({
        state: "destroying",
        ownerEpoch: attached.ownerEpoch + 1,
        destroyRequestedAtMs: 1_000,
        leaseId: ready.leaseId,
      });
      const [pending] = await placementStore.listPendingWorkspaceResultsAsync();
      expect(pending).toMatchObject({ workspaceAcceptedAtMs: 1_000 });
      if (!pending?.stagedResultRef) {
        throw new Error("reclaim fixture did not retain its staged result");
      }
      let recovery = harness;
      if (refState === "removed-before-restart") {
        expect(
          await runCommandWithTimeout(
            [
              "git",
              "-C",
              workspacePath,
              "update-ref",
              "-d",
              cleanupWorkerWorkspaceResultRef(pending.stagedResultRef),
            ],
            { timeoutMs: 10_000 },
          ),
        ).toMatchObject({ code: 0 });
        const restartedStore = createWorkerSessionPlacementStore({ database, now: () => 2_000 });
        await restartedStore.clearLocalTurnClaimsAfterRestartAsync();
        recovery = await createHarness(database, restartedStore, {
          workspacePath,
          publishAcceptedWorkspace,
          environmentService: environments,
        });
      }

      destroy.mockClear();
      await recovery.service.reconcileActive(ready.environmentId);
      expect(destroy).toHaveBeenCalledOnce();
      expect(recovery.placements.current()).toMatchObject({
        state: "draining",
        environmentId: ready.environmentId,
        activeOwnerEpoch: attached.ownerEpoch,
        turnClaim:
          refState === "retained"
            ? expect.objectContaining({ claimId: pending.claimId, runId: pending.runId })
            : null,
      });

      await expect(recovery.service.reclaim(REQUEST)).rejects.toThrow(
        refState === "retained"
          ? "Workspace recovery is still blocked"
          : "Active cloud worker does not match its session placement",
      );
      expect(await placementStore.listPendingWorkspaceResultsAsync()).toMatchObject([pending]);
      destroy.mockClear().mockResolvedValue(undefined);
      await recovery.service.reconcileActive(ready.environmentId);
      expect(destroy).toHaveBeenCalledOnce();
      await expect(recovery.service.reclaim(REQUEST)).resolves.toMatchObject({
        state: "reclaimed",
      });
      expect(environments.get(ready.environmentId)?.state).toBe("destroyed");
      expect(publishAcceptedWorkspace).toHaveBeenCalledWith(claim);
      expect(await placementStore.listPendingWorkspaceResultsAsync()).toEqual([]);
      await expect(readWorkspaceResult(workspacePath)).resolves.toBe("worker\n");
    },
  );

  it("does not destroy the worker while a nested session operation is running", async () => {
    const workspacePath = path.join(root, "running-session-operation");
    const harness = await createHarness(database, placementStore, { workspacePath });
    const { active, claim } = await seedWorkerTurn(harness);
    harness.markEnvironmentOwnerEpoch(active.activeOwnerEpoch);
    await stageWorkerResult(claim, workspacePath);
    await placementStore.authorizeWorkerTurnTools(claim, ["sessions_send"]);
    const binding = claim;
    expect(
      await placementStore.beginWorkerSessionToolOperation({
        claim: binding,
        toolName: "sessions_send",
        toolCallId: "running-session-operation-call",
        requestDigest: "running-session-operation-digest",
      }),
    ).toMatchObject({ kind: "execute" });
    await placementStore.handoffWorkspaceResultRecovery(claim);
    const { promise: toolAdmissionClosed, resolve: signalToolAdmissionClosed } = createDeferred();
    const closeWorkerTurnToolState = placementStore.closeWorkerTurnToolState.bind(placementStore);
    vi.spyOn(placementStore, "closeWorkerTurnToolState").mockImplementation((closingClaim) => {
      const closing = closeWorkerTurnToolState(closingClaim);
      signalToolAdmissionClosed();
      return closing;
    });

    const reconciliation = harness.service.reconcile();

    let completed = false;
    try {
      await Promise.race([
        toolAdmissionClosed,
        reconciliation.then(() => {
          throw new Error("Reconciliation completed before closing tool admission");
        }),
      ]);
      expect(placementStore.isWorkerTurnToolAuthorized(binding, "sessions_send")).toBe(false);
      expect(harness.environments.destroy).not.toHaveBeenCalled();
      expect(harness.placements.current()).toMatchObject({
        state: "draining",
        turnClaim: { claimId: claim.claimId },
      });
      expect(await placementStore.listPendingWorkspaceResultsAsync()).toHaveLength(1);
    } finally {
      try {
        completed = await placementStore.completeWorkerSessionToolOperation({
          sourceSessionId: claim.sessionId,
          sourceClaimId: claim.claimId,
          toolCallId: "running-session-operation-call",
          requestDigest: "running-session-operation-digest",
          resultJson: '{"status":"ok"}',
        });
      } finally {
        await reconciliation;
      }
    }
    expect(completed).toBe(true);

    expect(harness.environments.destroy).toHaveBeenCalledWith(active.environmentId);
    expect(harness.placements.current()).toMatchObject({ state: "reclaimed", turnClaim: null });
  });

  it.each([
    "surviving node",
    "same-instance node",
    "dead worker",
    "draining node",
    "destroy-requested node",
  ] as const)(
    "applies a staged result after restart while preserving only its active surviving node: %s",
    async (scenario) => {
      const workspacePath = path.join(root, "dead-worker-staged-result");
      const originalHarness = await createHarness(database, placementStore, { workspacePath });
      const { active, claim } = await seedWorkerTurn(originalHarness);
      const staged = await stageWorkerResult(claim, workspacePath);
      const sameGatewayInstance = scenario === "same-instance node";
      const preserved = scenario === "surviving node" || sameGatewayInstance;
      const restartedStore = sameGatewayInstance
        ? placementStore
        : createWorkerSessionPlacementStore({ database, now: () => 2_000 });
      const restartedHarness = await createHarness(database, restartedStore, { workspacePath });
      if (sameGatewayInstance) {
        await placementStore.handoffWorkspaceResultRecovery(claim);
      }
      if (scenario === "dead worker") {
        restartedHarness.markEnvironmentDestroyed();
      } else {
        restartedHarness.markEnvironmentNodeDeviceId("surviving-node");
        if (scenario === "draining node") {
          await restartedStore.startWorkspaceResultDrain(claim);
        } else if (scenario === "destroy-requested node") {
          vi.mocked(restartedHarness.environments.get).mockReturnValue({
            ...restartedHarness.attached,
            nodeDeviceId: "surviving-node",
            destroyRequestedAtMs: 2_000,
          });
        }
      }

      await restartedHarness.service.reconcile();

      await expect(readWorkspaceResult(workspacePath)).resolves.toBe("worker\n");
      expect(restartedHarness.placements.current()).toMatchObject({
        state: preserved ? "active" : "reclaimed",
        turnClaim: null,
        workspaceBaseManifestRef: staged.currentManifestRef,
      });
      expect(await restartedStore.listPendingWorkspaceResultsAsync()).toEqual([]);
      expect(restartedHarness.environments.startTunnel).not.toHaveBeenCalled();
      expect(restartedHarness.log).not.toContain("placement:failed");
      if (preserved) {
        expect(restartedHarness.environments.destroy).not.toHaveBeenCalled();
        expect(restartedHarness.environments.stopTunnel).toHaveBeenCalledOnce();
        expect(restartedHarness.environments.stopTunnel).toHaveBeenCalledWith(
          active.environmentId,
          active.activeOwnerEpoch,
        );
        expect(restartedHarness.placements.current()).toMatchObject({
          environmentId: active.environmentId,
          activeOwnerEpoch: active.activeOwnerEpoch,
          remoteWorkspaceDir: active.remoteWorkspaceDir,
        });
      } else if (scenario !== "dead worker") {
        expect(restartedHarness.environments.destroy).toHaveBeenCalledWith(active.environmentId);
      }
    },
  );

  it.each(["active", "active-node", "draining", "draining-reclaim", "accepted-reclaim"] as const)(
    "recovers a staged remote-exec %s result after restart clears its local claim",
    async (placementState) => {
      const workspacePath = path.join(root, `remote-exec-restart-${placementState}-result`);
      const originalHarness = await createHarness(database, placementStore, {
        workspacePath,
        destroyFailureCount: placementState === "accepted-reclaim" ? 1 : 0,
      });
      const active = await originalHarness.placements.seedActive(2, "remote-exec");
      if (active.state !== "active") {
        throw new Error("active placement fixture was not active");
      }
      const preservesNode = placementState === "active-node";
      const claimId = preservesNode
        ? "remote-exec-restart-node-turn"
        : `reclaim-remote-exec-restart-${placementState}`;
      const claimInput = makeClaimInput(active, claimId);
      const drain = async () => {
        expect(await placementStore.startDrain(placementTransition(active))).toMatchObject({
          state: "draining",
        });
      };
      if (placementState === "draining-reclaim" || placementState === "accepted-reclaim") {
        await drain();
      }
      const claim =
        placementState === "draining" || preservesNode
          ? await placementStore.claimTurn(claimInput)
          : await placementStore.claimReclaimWorkspaceResult(claimInput);
      if (placementState === "draining") {
        await drain();
      }
      const staged = await stagePendingWorkerWorkspaceResult({
        store: placementStore,
        claim,
        workspacePath,
        base: "base\n",
        current: "remote exec\n",
      });
      if (placementState === "accepted-reclaim") {
        originalHarness.markEnvironmentOwnerEpoch(active.activeOwnerEpoch);
        await placementStore.handoffWorkspaceResultRecovery(claim);
        await originalHarness.service.reconcile();
        expect(await placementStore.listPendingWorkspaceResultsAsync()).toMatchObject([
          { workspaceAcceptedAtMs: 1_000, placementGeneration: claim.placementGeneration },
        ]);
        expect(originalHarness.environments.destroy).toHaveBeenCalledOnce();
      }

      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
      database = openOpenClawStateDatabase({ env: { OPENCLAW_STATE_DIR: root } });
      const restartedStore = createWorkerSessionPlacementStore({ database, now: () => 2_000 });
      expect(await restartedStore.clearLocalTurnClaimsAfterRestartAsync()).toBe(1);
      expect(restartedStore.get(active.sessionId)).toMatchObject({
        state: placementState === "active" || preservesNode ? "active" : "draining",
        turnClaim: null,
      });
      expect(restartedStore.validateTurnClaim(claim)).toBe(false);
      await restartedStore.prepareWorkspaceResultClaim(claim);
      expect(restartedStore.validateWorkspaceResultClaim(claim)).toBe(true);
      for (const staleClaim of [
        { ...claim, claimId: `${claim.claimId}-stale` },
        { ...claim, runId: `${claim.runId}-stale` },
        { ...claim, placementGeneration: claim.placementGeneration - 1 },
        { ...claim, placementGeneration: claim.placementGeneration + 1 },
        { ...claim, placementGeneration: claim.placementGeneration + 2 },
        {
          ...claim,
          owner: {
            kind: "worker" as const,
            environmentId: active.environmentId,
            ownerEpoch: active.activeOwnerEpoch,
          },
        },
        {
          ...claim,
          owner: { ...claim.owner, environmentId: `${claim.owner.environmentId}-stale` },
        },
        {
          ...claim,
          owner: { ...claim.owner, ownerEpoch: (claim.owner.ownerEpoch ?? 0) + 1 },
        },
      ]) {
        expect(restartedStore.validateWorkspaceResultClaim(staleClaim)).toBe(false);
        await expect(restartedStore.acceptWorkspaceResult(staleClaim)).rejects.toThrow(
          "Cannot update stale worker workspace result",
        );
      }
      await expect(
        restartedStore.claimReclaimWorkspaceResult({
          ...claimInput,
          claimId: "reclaim-replacement",
          runId: "reclaim-replacement",
        }),
      ).rejects.toThrow("Worker workspace result is already pending");
      expect(restartedStore.validateWorkspaceResultClaim(claim)).toBe(true);
      const restartedHarness = await createHarness(database, restartedStore, { workspacePath });
      restartedHarness.markEnvironmentOwnerEpoch(active.activeOwnerEpoch);
      if (preservesNode) {
        restartedHarness.markEnvironmentNodeDeviceId("surviving-remote-exec-node");
      }
      if (placementState === "accepted-reclaim") {
        restartedHarness.markEnvironmentDestroyed();
        expect(restartedHarness.environments.get(active.environmentId)).toMatchObject({
          state: "destroyed",
          ownerEpoch: active.activeOwnerEpoch + 1,
        });
      }

      await restartedHarness.service.reconcile();

      await expect(readWorkspaceResult(workspacePath)).resolves.toBe("remote exec\n");
      expect(await restartedStore.listPendingWorkspaceResultsAsync()).toEqual([]);
      expect(restartedHarness.placements.current()).toMatchObject({
        state: preservesNode ? "active" : "reclaimed",
        turnClaim: null,
        workspaceBaseManifestRef: staged.currentManifestRef,
      });
      expect(restartedHarness.environments.startTunnel).not.toHaveBeenCalled();
      if (preservesNode) {
        expect(restartedHarness.environments.destroy).not.toHaveBeenCalled();
        expect(restartedHarness.environments.stopTunnel).toHaveBeenCalledWith(
          active.environmentId,
          active.activeOwnerEpoch,
        );
        expect(restartedHarness.placements.current()).toMatchObject({
          environmentId: active.environmentId,
          activeOwnerEpoch: active.activeOwnerEpoch,
          remoteWorkspaceDir: active.remoteWorkspaceDir,
        });
      }
      if (placementState === "accepted-reclaim") {
        expect(restartedHarness.environments.destroy).not.toHaveBeenCalled();
        expect(
          await showWorkspaceRef(
            workspacePath,
            cleanupWorkerWorkspaceResultRef(staged.stagedResultRef),
          ),
        ).not.toMatchObject({ code: 0 });
      }
    },
  );

  it("adopts a published result after a crash before its fence-row update", async () => {
    const workspacePath = path.join(root, "published-unrecorded-result");
    const originalHarness = await createHarness(database, placementStore, { workspacePath });
    const { claim } = await seedWorkerTurn(originalHarness);
    const staged = await stagePendingWorkerWorkspaceResult({
      store: placementStore,
      claim,
      workspacePath,
      base: "base\n",
      current: "worker\n",
      record: false,
    });
    const restartedStore = createWorkerSessionPlacementStore({ database, now: () => 2_000 });
    const restartedHarness = await createHarness(database, restartedStore, { workspacePath });
    restartedHarness.markEnvironmentDestroyed();

    await restartedHarness.service.reconcile();

    await expect(readWorkspaceResult(workspacePath)).resolves.toBe("worker\n");
    expect(restartedHarness.placements.current()).toMatchObject({
      state: "reclaimed",
      turnClaim: null,
      workspaceBaseManifestRef: staged.currentManifestRef,
    });
    expect(await restartedStore.listPendingWorkspaceResultsAsync()).toEqual([]);
  });

  it("resolves a diverged staged fence and retains its inspectable cloud ref", async () => {
    const workspacePath = path.join(root, "diverged-staged-result");
    const originalHarness = await createHarness(database, placementStore, { workspacePath });
    const { active, claim } = await seedWorkerTurn(originalHarness);
    const staged = await stageWorkerResult(claim, workspacePath);
    await fs.writeFile(path.join(workspacePath, "result.txt"), "local divergence\n");
    const restartedStore = createWorkerSessionPlacementStore({ database, now: () => 2_000 });
    const restartedHarness = await createHarness(database, restartedStore, { workspacePath });
    restartedHarness.markEnvironmentOwnerEpoch(active.activeOwnerEpoch);
    const secret = [
      String.fromCharCode(115, 107),
      "proj",
      "recovery",
      "abcdefghijklmnopqrstuvwxyz",
    ].join("-");
    const failure = new Error(
      `transcript report interrupted token=${secret} ${"detail ".repeat(200)}`,
    );
    restartedHarness.reportWorkspaceResultConflict
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(failure);
    restartedHarness.reportWorkspaceResultRecoveryFailure.mockRejectedValueOnce(
      new Error("recovery transcript temporarily unavailable"),
    );

    await restartedHarness.service.reconcile();

    expect(await restartedStore.listPendingWorkspaceResultsAsync()).toMatchObject([
      { stagedResultRef: staged.stagedResultRef, workspaceAcceptedAtMs: 2_000 },
    ]);
    expect(restartedStore.get(active.sessionId)).toMatchObject({
      state: "draining",
      turnClaim: { claimId: claim.claimId, runId: claim.runId },
    });
    expect(restartedHarness.environments.destroy).not.toHaveBeenCalled();
    expect(restartedHarness.reportWorkspaceResultRecoveryFailure).toHaveBeenCalledOnce();
    const recovery = restartedHarness.reportWorkspaceResultRecoveryFailure.mock.calls[0]?.[0];
    expect(recovery).toMatchObject({
      sessionId: active.sessionId,
      sessionKey: active.sessionKey,
      agentId: active.agentId,
      error: expect.stringContaining("transcript report interrupted"),
    });
    expect(JSON.stringify(recovery)).not.toContain(secret);
    expect(recovery?.error.length).toBeLessThanOrEqual(1_024);

    await restartedHarness.service.reconcile();

    expect(restartedHarness.reportWorkspaceResultRecoveryFailure).toHaveBeenCalledTimes(2);
    expect(await restartedStore.listPendingWorkspaceResultsAsync()).toHaveLength(1);
    expect(restartedHarness.environments.destroy).not.toHaveBeenCalled();
    expect(await showWorkspaceRef(workspacePath, staged.stagedResultRef)).toMatchObject({
      code: 0,
    });
    await fs.writeFile(path.join(workspacePath, "result.txt"), "later local edit\n");
    const finalStore = createWorkerSessionPlacementStore({ database, now: () => 3_000 });
    const finalHarness = await createHarness(database, finalStore, { workspacePath });
    finalHarness.markEnvironmentOwnerEpoch(active.activeOwnerEpoch);

    await finalHarness.service.reconcile();

    const recovered = finalHarness.placements.current();
    expect(recovered).toMatchObject({
      state: "reclaimed",
      turnClaim: null,
      workspaceResultConflict: {
        paths: ["result.txt"],
        stagedResultRef: staged.stagedResultRef,
      },
    });
    expect(recovered?.workspaceBaseManifestRef).not.toBe(staged.currentManifestRef);
    expect(await finalStore.listPendingWorkspaceResultsAsync()).toEqual([]);
    expect(finalHarness.environments.startTunnel).not.toHaveBeenCalled();
    expect(finalHarness.environments.destroy).toHaveBeenCalledWith(active.environmentId);
    expect(finalHarness.reportWorkspaceResultRecoveryFailure).not.toHaveBeenCalled();
    expect(finalHarness.log).not.toContain("placement:failed");
    expect(finalHarness.reportWorkspaceResultConflict).toHaveBeenCalledWith({
      sessionId: REQUEST.sessionId,
      sessionKey: REQUEST.sessionKey,
      agentId: REQUEST.agentId,
      paths: ["result.txt"],
      stagedResultRef: staged.stagedResultRef,
      totalCount: 1,
    });
    await expect(readWorkspaceResult(workspacePath)).resolves.toBe("later local edit\n");
    expect(await showWorkspaceRef(workspacePath, staged.stagedResultRef)).toMatchObject({
      code: 0,
    });
  });

  it("reports a post-accept revert to the original base as a conflict", async () => {
    const workspacePath = path.join(root, "accepted-clean-local-advance");
    const originalHarness = await createHarness(database, placementStore, { workspacePath });
    const { claim } = await seedWorkerTurn(originalHarness);
    const staged = await stageWorkerResult(claim, workspacePath);
    const acceptingStore = createWorkerSessionPlacementStore({ database, now: () => 2_000 });
    const acceptingHarness = await createHarness(database, acceptingStore, { workspacePath });
    acceptingHarness.markEnvironmentDestroyed();
    vi.spyOn(acceptingStore, "completeWorkspaceResultAndReleaseTurn").mockImplementationOnce(() => {
      throw new Error("release interrupted");
    });

    await acceptingHarness.service.reconcile();

    expect(await acceptingStore.listPendingWorkspaceResultsAsync()).toMatchObject([
      { workspaceAcceptedAtMs: 2_000 },
    ]);
    await fs.writeFile(path.join(workspacePath, "result.txt"), "base\n");
    const finalStore = createWorkerSessionPlacementStore({ database, now: () => 3_000 });
    const finalHarness = await createHarness(database, finalStore, { workspacePath });
    finalHarness.markEnvironmentDestroyed();

    await finalHarness.service.reconcile();

    expect(finalHarness.placements.current()).toMatchObject({
      state: "reclaimed",
      turnClaim: null,
      workspaceResultConflict: {
        paths: ["result.txt"],
        stagedResultRef: staged.stagedResultRef,
      },
    });
    await expect(readWorkspaceResult(workspacePath)).resolves.toBe("base\n");
    expect(await finalStore.listPendingWorkspaceResultsAsync()).toEqual([]);
  });

  it("does not replay an unchanged-hash conflicted apply after a crash", async () => {
    const workspacePath = path.join(root, "unchanged-hash-conflict");
    const originalHarness = await createHarness(database, placementStore, { workspacePath });
    const { active, claim } = await seedWorkerTurn(originalHarness);
    await stagePendingWorkerWorkspaceResult({
      store: placementStore,
      claim,
      workspacePath,
      current: "worker\n",
    });
    const baseManifestRef = placementStore.get(active.sessionId)?.workspaceBaseManifestRef;
    expect(
      (
        await runCommandWithTimeout(["mkfifo", path.join(workspacePath, "result.txt")], {
          timeoutMs: 10_000,
        })
      ).code,
    ).toBe(0);

    const interruptedStore = createWorkerSessionPlacementStore({ database, now: () => 2_000 });
    const interruptedHarness = await createHarness(database, interruptedStore, { workspacePath });
    interruptedHarness.markEnvironmentDestroyed();
    vi.spyOn(interruptedStore, "acceptWorkspaceResult").mockImplementationOnce(() => {
      throw new Error("acceptance interrupted");
    });
    await interruptedHarness.service.reconcile();

    const owner = {
      sessionId: active.sessionId,
      environmentId: active.environmentId,
      ownerEpoch: active.activeOwnerEpoch,
      placementGeneration: active.generation,
    };
    expect(await interruptedStore.loadWorkspaceReconciliation(owner)).toMatchObject({
      appliedManifestRef: baseManifestRef,
    });
    await fs.rm(path.join(workspacePath, "result.txt"));

    const finalStore = createWorkerSessionPlacementStore({ database, now: () => 3_000 });
    const finalHarness = await createHarness(database, finalStore, { workspacePath });
    finalHarness.markEnvironmentDestroyed();
    await finalHarness.service.reconcile();

    await expect(fs.stat(path.join(workspacePath, "result.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(finalHarness.placements.current()).toMatchObject({
      state: "reclaimed",
      workspaceResultConflict: { paths: ["result.txt"] },
    });
    expect(await finalStore.listPendingWorkspaceResultsAsync()).toEqual([]);
  });

  it.each(["turn", "input refresh"])(
    "reports the device's version after the Gateway died right after applying a conflicting save (%s)",
    async (phase) => {
      const workspacePath = path.join(root, "applied-before-publishing");
      const originalHarness = await createHarness(database, placementStore, { workspacePath });
      const { active, claim } = await seedWorkerTurn(originalHarness);
      const stagedResultRef = workerWorkspaceResultRef(
        claim.claimId + (phase === "turn" ? "" : WORKER_INPUT_RESULT_SUFFIX),
      );
      const staged = await stagePendingWorkerWorkspaceResult({
        store: placementStore,
        claim,
        workspacePath,
        base: "base\n",
        current: "device edit\n",
        record: false,
        stagedResultRef: preparedWorkerWorkspaceResultRef(stagedResultRef),
      });
      await fs.writeFile(path.join(workspacePath, "result.txt"), "Gateway edit\n");
      await applyStagedWorkerWorkspaceResult({
        root: workspacePath,
        stagedResultRef: staged.stagedResultRef,
        expectedBaseManifestRef: staged.baseManifestRef,
        journal: createWorkspaceResultJournal({
          placement: active,
          placements: placementStore,
          turnClaim: claim,
        }).adapter,
      });

      const finalStore = createWorkerSessionPlacementStore({ database, now: () => 2_000 });
      const finalHarness = await createHarness(database, finalStore, { workspacePath });
      finalHarness.markEnvironmentDestroyed();
      await finalHarness.service.reconcile();

      expect(await finalStore.listPendingWorkspaceResultsAsync()).toEqual([]);
      expect(finalHarness.placements.current()).toMatchObject({
        turnClaim: null,
        workspaceResultConflict: { paths: ["result.txt"], stagedResultRef },
      });
      await workspaceResults.withStagedWorkerWorkspaceResult(
        { root: workspacePath, stagedResultRef },
        async ({ stagingRoot }) => {
          expect(await fs.readFile(path.join(stagingRoot, "result.txt"), "utf8")).toBe(
            "device edit\n",
          );
        },
      );
    },
  );
});
