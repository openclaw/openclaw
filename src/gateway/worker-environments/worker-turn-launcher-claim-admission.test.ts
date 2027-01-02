import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { installSessionPlacementAdmissionProvider } from "../../agents/session-placement-admission.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { loadSessionEntry } from "../../config/sessions/session-accessor.js";
import { waitForSessionRunEnd } from "../../sessions/session-controller.run-end.test-support.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { placementTurnOwner } from "./placement-record.js";
import { completeWorkerWorkspaceTeardown } from "./placement-teardown.js";
import { waitForPendingWorkerResult } from "./worker-turn-admission.js";
import {
  appendNativeRunnerReply,
  createLauncher,
  createRemoteExecTunnel,
  currentTurnClaim,
  nativeRunnerReply,
  environmentForTunnel,
  expectUncalled,
  executeTurn,
  localResult,
  runIdentity,
} from "./worker-turn-launcher-flow.test-support.js";
import {
  ENVIRONMENT_ID,
  MANIFEST_REF,
  OWNER_EPOCH,
  SESSION_ID,
  attachedEnvironment,
  cleanupWorkerTurnLauncherTest,
  database,
  dispatchInitialWorkerPlacement,
  createWorkerSessionTurnPlacementProvider,
  openSessionManager,
  pairedDeviceEnvironment,
  placements,
  seedActivePlacement,
  sessionTarget,
  setupWorkerTurnLauncherTest,
  turn,
  withWorkerCompactionAdoption,
} from "./worker-turn-launcher.test-support.js";

afterAll(closeStateDatabaseForTest);

async function claimActiveTurn(prefix: string) {
  await seedActivePlacement();
  const active = placements.get(SESSION_ID);
  if (active?.state !== "active") {
    throw new Error("expected active placement");
  }
  const claim = await placements.claimTurn({
    ...runIdentity(`${prefix}-run`),
    claimId: `${prefix}-claim`,
    owner: placementTurnOwner(active),
  });
  return { active, claim };
}

describe("worker turn launcher claim admission", () => {
  beforeEach(setupWorkerTurnLauncherTest);
  afterEach(() => cleanupWorkerTurnLauncherTest({ reuseReadWorkers: true }));

  it("keeps fresh remote-exec input unclaimed when provider observation is unavailable", async () => {
    await seedActivePlacement();
    const environments = environmentForTunnel({
      startTunnel: vi.fn(async () => {
        throw new Error("unexpected worker launch");
      }),
      inspectTurnLease: vi.fn(async () => {
        throw new Error("provider observation unavailable");
      }),
    });
    const provider = createLauncher({ environments });
    const runLocal = vi.fn(localResult);
    const onAdmitted = vi.fn();
    const runId = "provider-observation-unavailable";
    await expect(
      provider.executeTurn(runIdentity(runId), turn(runId), runLocal, onAdmitted),
    ).rejects.toThrow("provider observation unavailable");
    expect(placements.get(SESSION_ID)).toMatchObject({ state: "active", turnClaim: null });
    expect(await placements.listPendingWorkspaceResultsAsync()).toEqual([]);
    expectUncalled(
      runLocal,
      onAdmitted,
      environments.startTunnel,
      environments.acquireTurnCredential,
      environments.destroy,
    );
  });

  it("rejects compaction successors throughout the remote-exec placement lifecycle without changing ownership", async () => {
    const executionMode = "remote-exec";
    const provider = createLauncher();
    const successorGate = vi.spyOn(provider, "assertCompactionSuccessorAllowed");
    const uninstall = installSessionPlacementAdmissionProvider(provider);
    try {
      await withWorkerCompactionAdoption("run-placement-compaction", async (adopt) => {
        const successorId = "session-unsupported-successor";
        const assertRejected = async () => {
          const before = placements.get(SESSION_ID);
          const entryBefore = loadSessionEntry(sessionTarget);
          await expect(adopt(successorId), before?.state).rejects.toThrow(
            /worker placement.*same session ID/u,
          );
          expect(placements.get(SESSION_ID)).toEqual(before);
          expect(loadSessionEntry(sessionTarget)).toEqual(entryBefore);
          expect(await placements.getAsync(successorId)).toBeUndefined();
        };
        const localClaim = await placements.claimTurn({
          ...sessionTarget,
          claimId: "local-before-dispatch",
          runId: "run-placement-compaction",
          owner: { kind: "local" },
        });
        const placement = await dispatchInitialWorkerPlacement({
          database,
          placements,
          identity: { ...sessionTarget, executionMode },
          workspace: "/worker/workspace",
          onTransition: async (current) => {
            if (current.state === "requested") {
              await expect(adopt(SESSION_ID)).resolves.toBeUndefined();
              expect(successorGate).not.toHaveBeenCalled();
            }
            await assertRejected();
            if (current.state === "requested") {
              expect(placements.validateTurnClaim(localClaim)).toBe(true);
              await placements.releaseTurn(localClaim);
            }
          },
        });
        const workerClaim = await placements.claimTurn({
          ...sessionTarget,
          claimId: "active-worker-compaction",
          runId: "run-placement-compaction",
          owner: placementTurnOwner(placement),
        });
        await assertRejected();
        const draining = await placements.startDrain({
          sessionId: SESSION_ID,
          environmentId: ENVIRONMENT_ID,
          ownerEpoch: OWNER_EPOCH,
          expectedGeneration: placement.generation,
        });
        await assertRejected();
        expect(placements.validateTurnClaim(workerClaim)).toBe(true);
        await placements.releaseTurn(workerClaim);
        const reconciling = await placements.startReconcile({
          sessionId: SESSION_ID,
          environmentId: ENVIRONMENT_ID,
          ownerEpoch: OWNER_EPOCH,
          expectedGeneration: draining.generation,
        });
        await assertRejected();
        await placements.transition({
          sessionId: SESSION_ID,
          from: "reconciling",
          to: "reclaimed",
          expectedGeneration: reconciling.generation,
        });
        await assertRejected();
        await placements.startDispatch({ ...sessionTarget, executionMode });
        await placements.fail({
          sessionId: SESSION_ID,
          recoveryError: "fixture dispatch failed",
        });
        await assertRejected();
      });
    } finally {
      uninstall();
    }
  });

  it("holds a remote-exec replacement across pending-result admission and reconciliation", async () => {
    const { claim: priorClaim } = await claimActiveTurn("prior-result");
    const projectionReads = vi.spyOn(placements, "readProjection");
    let readsBeforeClaim = 0;
    const claimTurn = placements.claimTurn.bind(placements);
    vi.spyOn(placements, "claimTurn").mockImplementationOnce(async (...args) => {
      readsBeforeClaim = projectionReads.mock.calls.length;
      try {
        return await claimTurn(...args);
      } catch (error) {
        await placements.markWorkspaceResultPending(priorClaim);
        throw error;
      }
    });
    const waitForRelease = vi.spyOn(placements, "waitForTurnClaimRelease");
    const provider = createLauncher();

    const replacement = executeTurn(provider, "next-run");
    void replacement.catch(() => undefined);
    await vi.waitFor(() => expect(waitForRelease).toHaveBeenCalledOnce());
    expect(waitForRelease).toHaveBeenCalledWith(SESSION_ID, {
      signal: expect.any(AbortSignal),
    });
    expect(placements.get(SESSION_ID)?.turnClaim?.runId).toBe(priorClaim.runId);

    await placements.updateWorkspaceBaseManifest({
      claim: priorClaim,
      manifestRef: MANIFEST_REF,
    });
    await placements.acceptWorkspaceResult(priorClaim);
    await placements.completeWorkspaceResultAndReleaseTurn(priorClaim);
    await expect(replacement).rejects.toThrow(
      "Active remote-exec placement does not match its attached environment",
    );
    expect(readsBeforeClaim).toBe(1);
  });

  it("returns a recovery outcome for restart-cleared claim retry", async () => {
    const runId = "restart-result-run";
    await seedActivePlacement("remote-exec");
    const priorClaim = await placements.claimTurn({
      ...sessionTarget,
      claimId: "restart-result-claim",
      runId: "restart-result-run",
      owner: { kind: "local", environmentId: ENVIRONMENT_ID, ownerEpoch: OWNER_EPOCH },
    });
    await placements.markWorkspaceResultPending(priorClaim);
    await placements.recordStagedWorkspaceResult(
      priorClaim,
      "refs/openclaw/worker-results/missing",
    );
    await placements.clearLocalTurnClaimsAfterRestartAsync();
    const pending = await placements.listPendingWorkspaceResultsAsync();
    expect(pending).toMatchObject([
      { stagedResultRef: "refs/openclaw/worker-results/missing", workspaceAcceptedAtMs: null },
    ]);
    expect(placements.get(SESSION_ID)?.turnClaim).toBeNull();

    await expect(
      waitForPendingWorkerResult({
        placements,
        environments: { get: pairedDeviceEnvironment },
        sessionId: SESSION_ID,
      }),
    ).rejects.toThrow("Workspace recovery is still pending");
    const runLocal = vi.fn(localResult);
    const provider = createLauncher();
    await expect(
      provider.executeTurn({ ...sessionTarget, runId }, turn(runId), runLocal),
    ).rejects.toThrow("Wait for workspace recovery to finish before retrying");
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(runLocal).not.toHaveBeenCalled();
    expect(await placements.listPendingWorkspaceResultsAsync()).toEqual(pending);
    expect(placements.get(SESSION_ID)?.turnClaim).toBeNull();
  });

  it("redispatches the admitted replacement after pending-result recovery reclaims it", async () => {
    const { active, claim: priorClaim } = await claimActiveTurn("reclaimed-result");
    await placements.markWorkspaceResultPending(priorClaim);
    await placements.startWorkspaceResultDrain(priorClaim);
    vi.spyOn(placements, "waitForTurnClaimRelease").mockImplementationOnce(async () => {
      await placements.updateWorkspaceBaseManifest({
        claim: priorClaim,
        manifestRef: MANIFEST_REF,
      });
      await placements.acceptWorkspaceResult(priorClaim);
      await completeWorkerWorkspaceTeardown({
        placements,
        turnClaim: priorClaim,
        environmentId: active.environmentId,
        ownerEpoch: active.activeOwnerEpoch,
      });
    });
    const redispatchPlacement = vi.fn(async () => {
      throw new Error("redispatch reached");
    });
    const provider = createLauncher({ redispatchPlacement });

    await expect(executeTurn(provider, "next-after-reclaim")).rejects.toThrow("redispatch reached");
    expect(redispatchPlacement).toHaveBeenCalledOnce();
    expect(placements.get(SESSION_ID)).toMatchObject({ state: "reclaimed", turnClaim: null });
  });

  it("waits for an exact cancelled remote-exec turn and preserves its placement for the next run", async () => {
    await seedActivePlacement();
    const cancelled = new AbortController();
    const cancellationStarted = createDeferred();
    const finishCancellation = createDeferred();
    const stopTunnel = vi.fn(async () => {});
    const destroy = vi.fn(async () => attachedEnvironment());
    const environments = environmentForTunnel({
      startTunnel: vi.fn(async () => createRemoteExecTunnel()),
      stopTunnel,
      destroy,
    });
    const provider = createWorkerSessionTurnPlacementProvider({ environments, placements });
    const firstRunId = "run-cancelled-worker";
    const stopped = new Error("operator stopped the previous turn");
    const firstRunner = vi.fn(async () => {
      cancellationStarted.resolve();
      await finishCancellation.promise;
      throw stopped;
    });
    const first = provider.executeTurn(
      runIdentity(firstRunId),
      { ...turn(firstRunId), abortSignal: cancelled.signal },
      firstRunner,
    );
    void first.catch(() => undefined);
    const replacementRunner = vi.fn(nativeRunnerReply("Recovered after cancellation", 41));
    let replacement: Promise<unknown> | undefined;

    try {
      await Promise.race([cancellationStarted.promise, first]);
      const firstClaim = currentTurnClaim();
      replacement = executeTurn(provider, "run-after-cancellation", replacementRunner);
      cancelled.abort(stopped);
      let replacementSettled = false;
      void replacement.then(
        () => {
          replacementSettled = true;
        },
        () => {
          replacementSettled = true;
        },
      );
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(replacementSettled).toBe(false);
      expect(placements.get(SESSION_ID)?.turnClaim).toMatchObject({
        claimId: firstClaim.claimId,
        runId: firstRunId,
      });
      expect(firstRunner).toHaveBeenCalledOnce();
      expect(replacementRunner).not.toHaveBeenCalled();

      finishCancellation.resolve();
      await expect(first).rejects.toThrow(stopped.message);
      await expect(replacement).resolves.toMatchObject({
        payloads: [{ text: "Recovered after cancellation" }],
      });
      await waitForSessionRunEnd(SESSION_ID, null);
      expect(replacementRunner).toHaveBeenCalledOnce();
      expectUncalled(stopTunnel, destroy);
      expect(placements.get(SESSION_ID)).toMatchObject({ state: "active", turnClaim: null });
      expect(await placements.listPendingWorkspaceResultsAsync()).toEqual([]);
    } finally {
      finishCancellation.resolve();
      await Promise.allSettled([first, replacement].filter((operation) => operation !== undefined));
    }
  });

  it("refuses successors, duplicates and drain while one remote-exec turn runs", async () => {
    await seedActivePlacement();
    const runnerStarted = createDeferred();
    const runnerFinished = createDeferred();
    const environments = environmentForTunnel({
      get: vi.fn(() => ({
        ...attachedEnvironment(),
        nodeDeviceId: "cloud-node-1",
        sshEndpoint: null,
      })),
      startTunnel: vi.fn(async () => createRemoteExecTunnel()),
    });
    const provider = createWorkerSessionTurnPlacementProvider({ environments, placements });
    const claim = runIdentity("run-overlap");
    const uninstall = installSessionPlacementAdmissionProvider(provider);
    try {
      await withWorkerCompactionAdoption("run-overlap", async (adopt, workerTurn) => {
        const controller = new AbortController();
        const queuedController = new AbortController();
        const queuedTurn = turn("run-overlap");
        const runLocal = vi.fn(async () => {
          runnerStarted.resolve();
          await runnerFinished.promise;
          return await appendNativeRunnerReply("Only native reply", 31);
        });
        const queuedRunLocal = vi.fn(localResult);
        const first = provider.executeTurn(
          claim,
          { ...workerTurn, abortSignal: controller.signal },
          runLocal,
        );
        void first.catch(() => undefined);
        try {
          await Promise.race([runnerStarted.promise, first]);
          const turnClaim = currentTurnClaim();
          const placementBefore = placements.get(SESSION_ID);
          const entryBefore = loadSessionEntry(sessionTarget);
          await expect(adopt("session-worker-successor")).rejects.toThrow(
            /worker placement.*same session ID/u,
          );
          expect(placements.get(SESSION_ID)).toEqual(placementBefore);
          expect(loadSessionEntry(sessionTarget)).toEqual(entryBefore);
          expect(placements.validateTurnClaim(turnClaim)).toBe(true);
          const queued = provider.executeTurn(
            claim,
            { ...queuedTurn, abortSignal: queuedController.signal },
            queuedRunLocal,
          );
          void queued.catch(() => undefined);
          queuedController.abort(new Error("Queued duplicate cancelled"));
          await expect(queued).rejects.toThrow("Queued duplicate cancelled");
          expect(runLocal).toHaveBeenCalledOnce();
          expect(queuedRunLocal).not.toHaveBeenCalled();
          expect(controller.signal.aborted).toBe(false);
          expect(placements.validateTurnClaim(turnClaim)).toBe(true);
          const active = placements.get(SESSION_ID);
          if (active?.state !== "active") {
            throw new Error("expected active placement before drain race");
          }
          await expect(
            placements.startDrain({
              sessionId: active.sessionId,
              environmentId: active.environmentId,
              ownerEpoch: active.activeOwnerEpoch,
              expectedGeneration: active.generation,
            }),
          ).rejects.toThrow("pending cloud workspace result");
          runnerFinished.resolve();
          await expect(first).resolves.toMatchObject({ payloads: [{ text: "Only native reply" }] });
          await waitForSessionRunEnd(SESSION_ID, null);
          const completedPlacement = placements.get(SESSION_ID);
          if (completedPlacement?.state !== "active") {
            throw new Error("expected active placement after native turn completion");
          }
          await placements.startDrain({
            sessionId: completedPlacement.sessionId,
            environmentId: completedPlacement.environmentId,
            ownerEpoch: completedPlacement.activeOwnerEpoch,
            expectedGeneration: completedPlacement.generation,
          });
          expect(placements.get(SESSION_ID)).toMatchObject({ state: "draining", turnClaim: null });
        } finally {
          controller.abort();
          queuedController.abort();
          queuedTurn.preparedRunAdmission.close();
          runnerFinished.resolve();
          await Promise.allSettled([first]);
        }
      });
    } finally {
      uninstall();
    }
  });

  it("keeps an active placement after a failed native turn and admits the next turn", async () => {
    await seedActivePlacement();
    const claimIds: string[] = [];
    const stopTunnel = vi.fn(async () => {});
    const destroy = vi.fn(async () => attachedEnvironment());
    const environments = environmentForTunnel({
      startTunnel: vi.fn(async () => createRemoteExecTunnel()),
      stopTunnel,
      destroy,
    });
    const provider = createWorkerSessionTurnPlacementProvider({ environments, placements });
    const failingRunner = vi.fn(async (): Promise<never> => {
      claimIds.push(currentTurnClaim().claimId);
      await (
        await openSessionManager()
      ).appendMessageAsync(
        makeAgentAssistantMessage({
          content: [{ type: "text", text: "Remote model failed" }],
          stopReason: "error",
          errorMessage: "Cloud worker turn failed",
          timestamp: 31,
        }),
      );
      throw new Error("Cloud worker turn failed");
    });
    const recoveredRunner = vi.fn(async () => {
      claimIds.push(currentTurnClaim().claimId);
      return await appendNativeRunnerReply("Recovered worker reply", 41);
    });

    await expect(executeTurn(provider, "run-model-failed", failingRunner)).rejects.toThrow(
      "Cloud worker turn failed",
    );
    expect(placements.get(SESSION_ID)).toMatchObject({ state: "active", turnClaim: null });
    expect(await placements.listPendingWorkspaceResultsAsync()).toEqual([]);

    await expect(
      executeTurn(provider, "run-model-recovered", recoveredRunner),
    ).resolves.toMatchObject({
      payloads: [{ text: "Recovered worker reply" }],
    });
    await waitForSessionRunEnd(SESSION_ID, null);
    expect(claimIds).toHaveLength(2);
    expect(claimIds[0]).not.toBe(claimIds[1]);
    expectUncalled(stopTunnel, destroy);
    expect(placements.get(SESSION_ID)).toMatchObject({ state: "active", turnClaim: null });
  });
});
