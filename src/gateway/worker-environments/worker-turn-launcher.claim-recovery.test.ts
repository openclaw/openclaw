import { describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { createEmbeddedRunLaneController } from "../../agents/embedded-agent-runner/run/lane-controller.js";
import { abortAndDrainEmbeddedAgentRun } from "../../agents/embedded-agent-runner/runs.js";
import {
  installSessionPlacementAdmissionProvider,
  withSessionPlacementTurnAdmission,
  withLocalSessionPlacementTurnSettlement,
  type SessionPlacementTurnParams,
} from "../../agents/session-placement-admission.js";
import { resolveSessionPlacementTurnSettlementAssertion } from "../../agents/session-placement-forced-terminal-settlement.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { getCommandLaneSnapshot } from "../../process/command-queue.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { waitForReplyRunSuccessorAdmission } from "../../sessions/session-controller.wait.js";
import { projectPlacementTurnClaim } from "./placement-record.js";
import {
  appendNativeRunnerReply,
  createLauncher as createProvider,
  createRemoteExecTunnel,
  installLauncherTest,
  localResult,
  runIdentity,
} from "./worker-turn-launcher-flow.test-support.js";
import {
  ENVIRONMENT_ID,
  OWNER_EPOCH,
  attachedEnvironment,
  root,
  seedActivePlacement,
  SESSION_ID,
  SESSION_KEY,
  placements,
  sessionTarget,
  turn,
  unusedEnvironments,
  workerTurnRequest,
} from "./worker-turn-launcher.test-support.js";
import { createWorkerWorkspaceOperationCoordinator } from "./workspace-operation-coordinator.js";

installLauncherTest();

const createOperation = () =>
  createReplyOperation({ sessionId: SESSION_ID, sessionKey: SESSION_KEY, resetTriggered: false });
const currentClaim = () => placements.get(SESSION_ID)?.turnClaim;
const pendingResults = () => placements.listPendingWorkspaceResultsAsync();
const expectSuccessorAdmission = async () =>
  expect(waitForReplyRunSuccessorAdmission(SESSION_KEY, null)).resolves.toMatchObject({
    settled: true,
  });

async function underRetiredParent(
  provider: ReturnType<typeof createProvider>,
  task: () => Promise<void>,
) {
  let assertParent: (() => void) | undefined;
  await provider.executeLocalTurn(
    {
      ...workerTurnRequest("parent-run"),
      sessionId: "parent-session",
      sessionKey: "agent:main:parent",
    },
    async () => {
      assertParent = resolveSessionPlacementTurnSettlementAssertion();
      await task();
    },
  );
  expect(assertParent).toBeTypeOf("function");
  expect(assertParent).toThrow("settlement is closed");
}

function createLane(initialParams: SessionPlacementTurnParams) {
  let params = initialParams;
  let generation = getAgentEventLifecycleGeneration();
  return createEmbeddedRunLaneController({
    getParams: () => params,
    setParams: (value) => {
      params = value;
    },
    getLifecycleGeneration: () => generation,
    setLifecycleGeneration: (value) => {
      generation = value;
    },
    initialQueuedLifecycleGeneration: generation,
    globalLane: "claim-recovery-global",
  });
}

describe("local claim recovery before backend registration", () => {
  it.each(["local", "standalone", "remote", "embedded", "CLI"] as const)(
    "admits a %s child after its inherited parent claim closes",
    async (execution) => {
      const provider = createProvider();
      const gate = createDeferred();
      const localTask = vi.fn(async () => {
        if (execution === "local") {
          expect(currentClaim()?.runId).toBe("child-run");
        }
        return { meta: { durationMs: 1 } };
      });
      const remoteTask = vi.fn<typeof provider.executeTurn>(
        async (_claim, _params, _runLocal, onAdmitted) => {
          onAdmitted?.();
          return { meta: { durationMs: 2 } };
        },
      );
      const queued = execution !== "embedded" && execution !== "CLI";
      let uninstall = queued ? installSessionPlacementAdmissionProvider(provider) : () => {};
      let child: Promise<unknown> | undefined;
      try {
        await underRetiredParent(provider, async () => {
          if (queued) {
            const lane = createLane(turn("child-run"));
            child = lane.enqueueSession(async () => {
              await gate.promise;
              lane.throwIfAborted();
              return lane.enqueueGlobal(localTask);
            });
          } else {
            child = gate.promise.then(() => {
              const params = turn("standalone-run");
              return execution === "CLI"
                ? withLocalSessionPlacementTurnSettlement(params, localTask)
                : withSessionPlacementTurnAdmission(params, params, localTask);
            });
          }
        });
        if (execution !== "local") {
          uninstall();
          uninstall = () => {};
        }
        if (execution === "remote") {
          uninstall = installSessionPlacementAdmissionProvider({
            assertCompactionSuccessorAllowed: () => {},
            executeLocalTurn: provider.executeLocalTurn,
            executeTurn: remoteTask,
          });
        }
        gate.resolve();
        await expect(child).resolves.toMatchObject({
          meta: { durationMs: execution === "remote" ? 2 : 1 },
        });
        expect([localTask.mock.calls.length, remoteTask.mock.calls.length]).toEqual(
          execution === "remote" ? [0, 1] : [1, 0],
        );
        expect((await placements.getAsync(SESSION_ID))?.turnClaim ?? null).toBeNull();
      } finally {
        gate.resolve();
        await Promise.allSettled([child]);
        uninstall();
      }
    },
  );

  it.each(["preflight", "attempt admission", "terminal result"])(
    "releases fenced pre-backend admission while retaining raw work and fences its late %s",
    async (stage) => {
      const provider = createProvider();
      const uninstall = installSessionPlacementAdmissionProvider(provider);
      const clock = vi.spyOn(Date, "now");
      const operation = createOperation();
      const params = {
        ...turn("run-preflight"),
        replyOperation: operation,
        abortSignal: operation.abortSignal,
      };
      const lane = createLane(params);
      const started = createDeferred();
      const resume = createDeferred();
      const replacementStarted = createDeferred();
      const finishReplacement = createDeferred();
      const modelStart = vi.fn();
      let oldRun: Promise<unknown> | undefined;
      let replacement: Promise<unknown> | undefined;
      try {
        oldRun = lane.enqueueSession(() =>
          lane.enqueueGlobal(async () => {
            const admittedRunContext = await params.preparedRunAdmission.admit("embedded");
            started.resolve();
            await resume.promise;
            if (stage === "preflight") {
              lane.throwIfAborted();
            } else if (stage === "attempt admission") {
              lane.createAttemptControls({ admittedRunContext }).close();
            }
            modelStart();
            return { meta: { durationMs: 1 } };
          }),
        );
        let oldSettled = false;
        const oldOutcome = oldRun.then(
          () => {
            oldSettled = true;
          },
          (error: unknown) => {
            oldSettled = true;
            return error;
          },
        );
        await started.promise;
        expect(currentClaim()).not.toBeNull();
        clock.mockReturnValue(Date.now() + 6 * 60_000);
        const recovery = abortAndDrainEmbeddedAgentRun({
          sessionId: SESSION_ID,
          sessionKey: SESSION_KEY,
          settleMs: 100,
          forceClear: true,
          reason: "stuck_recovery",
        });
        await expect(recovery).resolves.toMatchObject({
          aborted: true,
          drained: false,
          forceCleared: true,
        });
        clock.mockRestore();
        expect(currentClaim() ?? null).toBeNull();
        await operation.ownerSettlement;
        await expectSuccessorAdmission();
        expect(oldSettled).toBe(false);
        expect(getCommandLaneSnapshot("claim-recovery-global").activeCount).toBe(1);
        replacement = withSessionTurn(
          {
            sessionKey: SESSION_KEY,
            sessionId: SESSION_ID,
            agentId: "main",
            storePath: sessionTarget.storePath,
          },
          () =>
            provider.executeLocalTurn({ ...sessionTarget, runId: "replacement" }, async () => {
              replacementStarted.resolve();
              await finishReplacement.promise;
            }),
        );
        await awaitGateBeforeSettlement(
          replacementStarted.promise,
          replacement,
          "Replacement settled before entering placement admission",
        );
        const replacementClaim = currentClaim()?.claimId;
        expect(replacementClaim).toBeTruthy();
        expect(oldSettled).toBe(false);
        expect(getCommandLaneSnapshot("claim-recovery-global").activeCount).toBe(1);
        resume.resolve();
        expect(await oldOutcome).toBeInstanceOf(Error);
        expect(modelStart).toHaveBeenCalledTimes(stage === "terminal result" ? 1 : 0);
        operation.complete();
        expect(getCommandLaneSnapshot("claim-recovery-global").activeCount).toBe(0);
        expect(currentClaim()?.claimId).toBe(replacementClaim);
      } finally {
        clock.mockRestore();
        resume.resolve();
        finishReplacement.resolve();
        await Promise.allSettled([oldRun]);
        operation.complete();
        await Promise.allSettled([replacement]);
        params.preparedRunAdmission.close();
        uninstall();
      }
    },
  );

  it.each(["before", "during"])(
    "does not start local work for a reply cancelled %s admission",
    async (timing) => {
      const provider = createProvider();
      const uninstall = installSessionPlacementAdmissionProvider(provider);
      const operation = createOperation();
      const params = {
        ...turn("run-cleared-before-admission"),
        replyOperation: operation,
        abortSignal: operation.abortSignal,
      };
      const run = vi.fn(localResult);
      try {
        if (timing === "before") {
          operation.abortByUser();
        }
        await expect(
          withSessionPlacementTurnAdmission(params, params, run, () => {
            if (timing === "during") {
              operation.abortByUser();
            }
          }),
        ).rejects.toThrow();
        expect(run).not.toHaveBeenCalled();
        expect((await placements.getAsync(SESSION_ID))?.turnClaim ?? null).toBeNull();
      } finally {
        operation.complete();
        uninstall();
      }
    },
  );
});

describe("remote-exec pre-execution claim recovery", () => {
  it.each(["workspace resolution", "workspace queue", "workspace mutation"] as const)(
    "recovers a warm second turn blocked in %s with exact custody",
    async (stage) => {
      await seedActivePlacement();
      const entered = createDeferred();
      const resume = createDeferred();
      const successorEntered = createDeferred();
      const finishSuccessor = createDeferred();
      const coordinator = createWorkerWorkspaceOperationCoordinator();
      const pauseAt = async (expected: typeof stage) => {
        if (blockSecond && stage === expected) {
          entered.resolve();
          await resume.promise;
        }
      };
      let blockSecond = false;
      let queuedBlocker: Promise<void> | undefined;
      const nativeRun = vi.fn(async () => {
        if (blockSecond) {
          throw new Error("unexpected native execution for a blocked turn");
        }
        return await appendNativeRunnerReply("First turn complete", 41);
      });
      const environment: ReturnType<typeof attachedEnvironment> = {
        ...attachedEnvironment(),
        nodeDeviceId: "worker-node",
        sshEndpoint: null,
      };
      const environments = {
        ...unusedEnvironments(),
        get: () => environment,
        startTunnel: async () =>
          createRemoteExecTunnel({
            environmentId: environment.environmentId,
            ownerEpoch: environment.ownerEpoch,
          }),
      };
      let workspaceCalls = 0;
      const provider = createProvider({
        environments,
        reconcileActivePlacement: async () => {},
        resolveWorkspace: async () => {
          workspaceCalls++;
          if (workspaceCalls === 3 && blockSecond) {
            successorEntered.resolve();
            await finishSuccessor.promise;
            throw new Error("successor finished");
          }
          await pauseAt("workspace resolution");
          return { kind: "local", path: root };
        },
        workspaceOperations: {
          run(environmentId, task, ...options) {
            const result = coordinator.run(
              environmentId,
              async () => {
                if (blockSecond && stage === "workspace mutation") {
                  await pauseAt("workspace mutation");
                  expect(currentClaim()?.runId).toBe("blocked-second");
                }
                return await task();
              },
              ...options,
            );
            if (blockSecond && stage === "workspace queue") {
              entered.resolve();
            }
            return result;
          },
        },
      });
      const first = turn("warm-first");
      const second = turn("blocked-second");
      let blockedOperation: ReplyOperation | undefined;
      const execute = (input: ReturnType<typeof turn>) =>
        withSessionTurn(
          { sessionId: SESSION_ID, sessionKey: SESSION_KEY, storePath: sessionTarget.storePath },
          async (operation, signal) => {
            if (input === second) {
              blockedOperation = operation;
            }
            return provider.executeTurn(
              runIdentity(input.runId),
              { ...input, replyOperation: operation, abortSignal: signal },
              nativeRun,
            );
          },
        );
      let blocked: Promise<unknown> | undefined;
      let successor: Promise<unknown> | undefined;
      let recovery: ReturnType<ReplyOperation["watchdog"]["tick"]> | undefined;
      const clock = vi.spyOn(Date, "now");
      try {
        await expect(execute(first)).resolves.toMatchObject({
          payloads: [{ text: "First turn complete" }],
        });
        await placements.waitForTurnClaimRelease(SESSION_ID, {});
        expect(placements.get(SESSION_ID)).toMatchObject({ state: "active", turnClaim: null });
        expect(await pendingResults()).toEqual([]);
        blockSecond = true;
        if (stage === "workspace queue") {
          queuedBlocker = coordinator.run(ENVIRONMENT_ID, () => resume.promise);
        }
        blocked = execute(second);
        const outcome = blocked.catch((error: unknown) => error);
        await awaitGateBeforeSettlement(
          entered.promise,
          outcome,
          "turn settled before reaching cancellation gate",
        );
        const oldClaim = currentClaim();
        const currentPlacement = placements.get(SESSION_ID);
        const oldTurnClaim =
          currentPlacement?.state === "active"
            ? projectPlacementTurnClaim(currentPlacement)
            : undefined;
        expect(oldClaim?.runId).toBe("blocked-second");
        if (!oldClaim || !oldTurnClaim) {
          throw new Error("Expected the blocked turn claim");
        }
        const fenced = stage !== "workspace resolution";
        const pendingBeforeCancellation = await pendingResults();
        if (fenced) {
          expect(pendingBeforeCancellation).toMatchObject([
            {
              sessionId: SESSION_ID,
              environmentId: ENVIRONMENT_ID,
              ownerEpoch: OWNER_EPOCH,
              placementGeneration: oldTurnClaim.placementGeneration,
              claimId: oldTurnClaim.claimId,
              runId: oldTurnClaim.runId,
              workspaceAcceptedAtMs: null,
              recoveryRequestedAtMs: null,
              stagedResultRef: null,
            },
          ]);
        } else {
          expect(pendingBeforeCancellation).toEqual([]);
        }
        expect(nativeRun).toHaveBeenCalledOnce();
        let settled = false;
        void outcome.then(() => {
          settled = true;
        });
        if (!blockedOperation) {
          throw new Error("Expected the actual admitted warm turn operation");
        }
        const operation = blockedOperation;
        let ownerSettled = false;
        void operation.ownerSettlement.then(() => {
          ownerSettled = true;
        });
        const deadlineAtMs = operation.watchdog.snapshot().semanticDeadlineAtMs;
        const cancelled = createDeferred();
        operation.abortSignal.addEventListener("abort", () => cancelled.resolve(), { once: true });
        clock.mockReturnValue(deadlineAtMs);
        recovery = operation.watchdog.tick(deadlineAtMs);
        await awaitGateBeforeSettlement(
          cancelled.promise,
          recovery,
          "stalled recovery finished before accepting cancellation",
        );
        expect(operation.abortSignal.aborted).toBe(true);
        expect(operation.result).toMatchObject({ kind: "failed", code: "run_stalled" });
        expect(operation.watchdog.snapshot().recovery?.startedAtMs).toBe(deadlineAtMs);
        if (stage === "workspace mutation") {
          expect(ownerSettled).toBe(false);
          expect(settled).toBe(false);
          expect(currentClaim()).toEqual(oldClaim);
          resume.resolve();
        }
        expect(await outcome).toMatchObject({ name: "AbortError" });
        if (fenced) {
          expect(currentClaim()).toEqual(oldClaim);
          const pending = (await pendingResults())[0]!;
          expect(pending).toMatchObject({
            claimId: oldTurnClaim.claimId,
            runId: oldTurnClaim.runId,
            placementGeneration: oldTurnClaim.placementGeneration,
            recoveryRequestedAtMs: expect.any(Number),
            workspaceAcceptedAtMs: null,
          });
          expect(nativeRun).toHaveBeenCalledOnce();
          return;
        }
        expect(currentClaim()).toBeNull();
        successor = execute(turn("successor-third"));
        void successor.catch(() => undefined);
        await awaitGateBeforeSettlement(
          successorEntered.promise,
          successor,
          "successor settled before reaching workspace gate",
        );
        const replacement = currentClaim();
        expect(replacement?.runId).toBe("successor-third");
        resume.resolve();
        expect(currentClaim()).toEqual(replacement);
        expect(nativeRun).toHaveBeenCalledOnce();
      } finally {
        resume.resolve();
        finishSuccessor.resolve();
        await Promise.allSettled([blocked, successor, queuedBlocker, recovery]);
        clock.mockRestore();
        first.preparedRunAdmission.close();
        second.preparedRunAdmission.close();
      }
    },
    180_000,
  );
});
