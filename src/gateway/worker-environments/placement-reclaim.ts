import { randomUUID } from "node:crypto";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { WorkerDispatchPlacement } from "./placement-dispatch-failure.js";
import { settleRepositoryDiskGatewayMove } from "./placement-dispatch-pending-move.js";
import type { WorkerPlacementMoveIntent } from "./placement-move-intent.types.js";
import type {
  WorkerPlacementReclaimBarriers,
  WorkerReclaimPlacement,
} from "./placement-reclaim-contract.js";
import { placementTurnOwner, reportPlacementTransition } from "./placement-record.js";
import type { PlacementRecoveryDeps } from "./placement-recovery-contract.js";
import { isExactAttachedEnvironment } from "./placement-target.js";
import { completeWorkerWorkspaceTeardown } from "./placement-teardown.js";
import {
  discardUnsavedDeviceWorkspace,
  resumeUnsavedDeviceWorkspace,
} from "./placement-unsaved-stop.js";
import { findPendingWorkerWorkspaceResult } from "./placement-workspace-result.js";
import type {
  WorkerPlacementAuthorization,
  WorkerPlacementReclaimRequest,
  WorkerPlacementReclaimSourceCheck,
} from "./service-contract.js";
import {
  createWorkerWorkspaceReconcileRequest,
  sessionWorkspaceRoot,
} from "./session-workspace.js";
import { WorkerTunnelOwnerDisconnectedError } from "./tunnel-contract.js";
import { abandonUnsavedDeviceResult } from "./unsaved-device-workspace.js";
import { boundedWorkerError } from "./worker-error.js";
import { AcceptedWorkspacePublicationIndeterminateError } from "./workspace-accepted-publication.js";
import {
  reconcileWorkspaceWithFinalFence,
  WorkerWorkspaceFinalFenceError,
} from "./workspace-finalize.js";
import { recoverWorkerWorkspaceReconciliation } from "./workspace-reconcile.js";
import {
  adoptReclaimedWorkspaceHistory,
  createWorkspaceResultJournal,
  finalizeWorkspaceResultConflicts,
  resolvePriorWorkspaceResultConflict,
  settleStagedWorkspaceResult,
} from "./workspace-result-settlement.js";
import {
  hasWorkerWorkspaceResultRef,
  preparedWorkerWorkspaceResultRef,
  workerWorkspaceResultRef,
} from "./workspace-result-staging.js";

const log = createSubsystemLogger("gateway/worker-placement");

export type WorkerPlacementReclaimOptions = Pick<
  WorkerPlacementReclaimBarriers,
  "runReclaimBarrier"
> &
  Pick<
    PlacementRecoveryDeps,
    | "placements"
    | "environments"
    | "workspaceOperations"
    | "isShuttingDown"
    | "prepareGatewayMove"
    | "withPreparedRecovery"
  >;

export function createWorkerPlacementReclaim(options: WorkerPlacementReclaimOptions) {
  const { environments, placements } = options;
  return async (
    request: WorkerPlacementReclaimRequest,
    moveIntent?: WorkerPlacementMoveIntent,
    authorize?: WorkerPlacementAuthorization,
    beforeDrain?: WorkerPlacementReclaimSourceCheck,
    onTransition?: (placement: WorkerDispatchPlacement) => void,
  ): Promise<WorkerReclaimPlacement> => {
    let stoppedGeneration: number | undefined;
    return await options.runReclaimBarrier({
      ...request,
      authorize,
      beforeDrain,
      begin: async (assertCurrent) => {
        const current = await placements.getAsync(request.sessionId);
        assertCurrent?.();
        beforeDrain?.assertCurrent?.();
        if (
          current?.state === "reclaimed" &&
          current.sessionKey === request.sessionKey &&
          current.agentId === request.agentId
        ) {
          return current;
        }
        if ((current?.state !== "active" && current?.state !== "draining") || current.turnClaim) {
          throw new Error(
            `Session ${request.sessionKey} cannot stop cloud worker from placement ${current?.state ?? "missing"}`,
          );
        }
        const environment = environments.get(current.environmentId);
        if (!isExactAttachedEnvironment(environment, current)) {
          throw new Error("Active cloud worker does not match its session placement");
        }
        if (current.state === "draining") {
          return current;
        }
        await abandonUnsavedDeviceResult({
          placements,
          environments,
          sessionId: current.sessionId,
          assertCurrent: () => {
            assertCurrent?.();
            beforeDrain?.assertCurrent?.();
          },
        });
        let draining: WorkerDispatchPlacement;
        stoppedGeneration = current.generation;
        try {
          draining = await placements.startDrain(
            {
              sessionId: current.sessionId,
              environmentId: current.environmentId,
              ownerEpoch: current.activeOwnerEpoch,
              expectedGeneration: current.generation,
              expectedUpdatedAtMs: current.updatedAtMs,
              requireUnclaimed: true,
            },
            () => {
              assertCurrent?.();
              beforeDrain?.assertCurrent?.();
              if (!isExactAttachedEnvironment(environments.get(current.environmentId), current)) {
                throw new Error("Active cloud worker does not match its session placement");
              }
            },
          );
        } catch (error) {
          if (!(error instanceof AcceptedWorkspacePublicationIndeterminateError)) {
            beforeDrain?.();
          }
          throw error;
        }
        if (draining.state !== "draining") {
          throw new Error(`Session ${request.sessionKey} did not enter draining placement`);
        }
        reportPlacementTransition(onTransition, draining);
        return draining;
      },
      reclaim: async (workspace, current, reauthorize) => {
        if (current.state === "reclaimed") {
          return current;
        }
        const claimReclaim = () => {
          const claimId = `reclaim-${randomUUID()}`;
          return placements.claimReclaimWorkspaceResult(
            {
              sessionId: current.sessionId,
              sessionKey: current.sessionKey,
              agentId: current.agentId,
              claimId,
              runId: claimId,
              owner: placementTurnOwner(current),
            },
            undefined,
            reauthorize,
          );
        };
        if (workspace.kind === "device-folder") {
          if (moveIntent || request.recoverToGateway) {
            throw new Error(
              "Device folders cannot move to the Gateway; reconnect the original device.",
            );
          }
          const claim = await claimReclaim();
          reauthorize?.();
          await placements.acceptWorkspaceResult(claim);
          await placements.closeWorkerTurnToolState(claim);
          reauthorize?.();
          await environments.destroy(current.environmentId);
          const completed = await completeWorkerWorkspaceTeardown({
            placements,
            turnClaim: claim,
            environmentId: current.environmentId,
            ownerEpoch: current.activeOwnerEpoch,
          });
          reportPlacementTransition(onTransition, completed);
          await environments
            .stopTunnel(current.environmentId, current.activeOwnerEpoch)
            .catch(() => undefined);
          return completed;
        }
        if (workspace.kind === "repository" && workspace.repository.diskAuthority) {
          if (moveIntent?.target.kind !== "gateway" || moveIntent.abandonSource) {
            throw new Error(
              "This repository disk requires an explicit Move to Gateway; the original disk is preserved",
            );
          }
          const claim = await claimReclaim();
          try {
            const completed = await options.withPreparedRecovery(
              current,
              () => {
                reauthorize?.();
                if (!placements.validateWorkspaceResultClaim(claim)) {
                  throw new Error("Repository disk move lost its durable result owner");
                }
              },
              (recovery) =>
                options.workspaceOperations.run(current.environmentId, () =>
                  settleRepositoryDiskGatewayMove({
                    deps: options,
                    placement: current,
                    turnClaim: claim,
                    workspace: recovery.workspace,
                    assertCurrent: recovery.assertCurrent,
                  }),
                ),
            );
            reportPlacementTransition(onTransition, completed);
            return completed;
          } catch (error) {
            if (
              !(error instanceof AcceptedWorkspacePublicationIndeterminateError) &&
              (await findPendingWorkerWorkspaceResult(placements, claim))
            ) {
              await placements.handoffWorkspaceResultRecovery(claim);
            }
            throw error;
          }
        }
        const root = sessionWorkspaceRoot(workspace);
        const journalPlacement = { ...current };
        let preparedClaim: Awaited<ReturnType<typeof claimReclaim>> | undefined;
        return await options.withPreparedRecovery(
          current,
          () => {
            reauthorize?.();
            if (preparedClaim && !placements.validateWorkspaceResultClaim(preparedClaim)) {
              throw new Error("Cloud worker stop lost its durable result owner");
            }
          },
          async (recovery) => {
            if (
              recovery.workspace.kind !== workspace.kind ||
              sessionWorkspaceRoot(recovery.workspace) !== sessionWorkspaceRoot(workspace)
            ) {
              throw new Error("Cloud worker stop workspace changed during preparation");
            }
            const reclaimClaim = await claimReclaim();
            preparedClaim = reclaimClaim;
            const reclaimResultRef = workerWorkspaceResultRef(reclaimClaim.claimId);
            const { adapter: journal, wasAccepted } = createWorkspaceResultJournal({
              placement: journalPlacement,
              placements,
              turnClaim: reclaimClaim,
              assertCurrent: recovery.assertCurrent,
            });
            const cancelUnstagedFailedReclaim = async (allowCommitted: boolean): Promise<void> => {
              await options.workspaceOperations.run(current.environmentId, async () => {
                const stillOwnsEmptyResult = (): boolean => {
                  const owned = placements.get(current.sessionId);
                  const currentEnvironment = environments.get(current.environmentId);
                  const pendingResult = placements.preparedWorkspaceResult(reclaimClaim);
                  return (
                    (allowCommitted || !wasAccepted()) &&
                    owned?.state === "draining" &&
                    owned.turnClaim?.claimId === reclaimClaim.claimId &&
                    reclaimClaim.owner.environmentId === current.environmentId &&
                    reclaimClaim.owner.ownerEpoch === current.activeOwnerEpoch &&
                    currentEnvironment?.state === "attached" &&
                    currentEnvironment.ownerEpoch === reclaimClaim.owner.ownerEpoch &&
                    currentEnvironment.attachedSessionIds.length === 1 &&
                    currentEnvironment.attachedSessionIds[0] === owned.sessionId &&
                    pendingResult?.workspaceAcceptedAtMs === null &&
                    pendingResult.stagedResultRef === null
                  );
                };
                if (!stillOwnsEmptyResult()) {
                  return;
                }
                const [canonicalExists, preparedExists] = await Promise.all([
                  hasWorkerWorkspaceResultRef({ root, stagedResultRef: reclaimResultRef }),
                  hasWorkerWorkspaceResultRef({
                    root,
                    stagedResultRef: preparedWorkerWorkspaceResultRef(reclaimResultRef),
                  }),
                ]);
                if (!canonicalExists && !preparedExists && stillOwnsEmptyResult()) {
                  recovery.assertCurrent();
                  await placements.closeWorkerTurnToolState(reclaimClaim);
                  recovery.assertCurrent();
                  await placements.cancelWorkspaceResultAndReleaseTurn(
                    reclaimClaim,
                    undefined,
                    reauthorize,
                  );
                }
              });
            };
            try {
              const pending = await journal.load();
              if (pending) {
                reauthorize?.();
                if (workspace.kind !== "local") {
                  throw new Error(
                    "Repository checkpoints cannot own a local reconciliation journal",
                  );
                }
                await recoverWorkerWorkspaceReconciliation({
                  root,
                  journal: pending,
                  assertCurrent: recovery.assertCurrent,
                });
                reauthorize?.();
                await journal.abort();
              }
              recovery.assertCurrent();
              const tunnel = await environments.startTunnel({
                environmentId: current.environmentId,
                ownerEpoch: current.activeOwnerEpoch,
              });
              const reclaimed = await options.workspaceOperations.run(
                current.environmentId,
                async () => {
                  const assertCurrent = () => {
                    recovery.assertCurrent();
                    reauthorize?.();
                    const owned = placements.preparedWorkspaceResultPlacement(reclaimClaim);
                    if (
                      owned?.state !== "draining" ||
                      owned.generation !== current.generation ||
                      owned.environmentId !== current.environmentId ||
                      owned.activeOwnerEpoch !== current.activeOwnerEpoch ||
                      owned.turnClaim?.claimId !== reclaimClaim.claimId ||
                      !placements.validateWorkspaceResultClaim(reclaimClaim)
                    ) {
                      throw new Error(
                        "Cloud worker stop lost its placement owner before reconciliation",
                      );
                    }
                  };
                  assertCurrent();
                  const quiescence = await tunnel.quiesceWorkspace(
                    current.remoteWorkspaceDir,
                    assertCurrent,
                  );
                  try {
                    assertCurrent();
                    const { reconciliation, applied } = await reconcileWorkspaceWithFinalFence({
                      quiescence,
                      assertCurrent,
                      reconcile: () =>
                        tunnel.reconcileWorkspace(
                          createWorkerWorkspaceReconcileRequest({
                            workspace,
                            remoteWorkspaceDir: current.remoteWorkspaceDir,
                            baseManifestRef: current.workspaceBaseManifestRef,
                            journal,
                            stagedResult: {
                              ref: reclaimResultRef,
                              record: (ref, workspaceId) => {
                                assertCurrent();
                                return placements.recordStagedWorkspaceResult(
                                  reclaimClaim,
                                  ref,
                                  workspaceId,
                                  assertCurrent,
                                );
                              },
                            },
                            assertCurrent,
                          }),
                        ),
                    });
                    if (reconciliation.changed && !wasAccepted()) {
                      throw new Error("Cloud worker stop did not commit its reconciled workspace");
                    }
                    assertCurrent();
                    await placements.acceptWorkspaceResult(reclaimClaim, reauthorize);
                    const recordedStagedResultRef = (
                      await findPendingWorkerWorkspaceResult(placements, reclaimClaim)
                    )?.stagedResultRef;
                    const conflictPaths = applied?.conflictPaths ?? [];
                    if (conflictPaths.length > 0 && !recordedStagedResultRef) {
                      throw new Error("Cloud worker stop conflict has no staged result reference");
                    }
                    const priorWorkspaceResultConflict = await resolvePriorWorkspaceResultConflict(
                      recovery.resolveConflict,
                      current,
                    );
                    reauthorize?.();
                    const conflictRetained = await finalizeWorkspaceResultConflicts({
                      assertCurrent: recovery.assertCurrent,
                      placements,
                      turnClaim: reclaimClaim,
                      conflictPaths,
                      priorConflict: priorWorkspaceResultConflict,
                      stagedResultRef: recordedStagedResultRef,
                      retainPriorConflict: !reconciliation.changed,
                      workspace,
                      report: recovery.reportConflict,
                    });
                    reauthorize?.();
                    await adoptReclaimedWorkspaceHistory({
                      ...recovery,
                      assertCurrent,
                      stagedResultRef: recordedStagedResultRef,
                    });
                    return await settleStagedWorkspaceResult({
                      assertCurrent: recovery.assertCurrent,
                      placements,
                      turnClaim: reclaimClaim,
                      workspace,
                      stagedResultRef: recordedStagedResultRef,
                      conflictRetained,
                      beforeComplete: async () => {
                        assertCurrent();
                        if (
                          workspace.kind === "repository" &&
                          moveIntent?.target.kind === "gateway"
                        ) {
                          if (!options.prepareGatewayMove) {
                            throw new Error("Repository workspace materialization is unavailable");
                          }
                          await options.prepareGatewayMove({
                            sessionId: current.sessionId,
                            sessionKey: current.sessionKey,
                            agentId: current.agentId,
                            assertCurrent,
                            quiescence,
                          });
                          assertCurrent();
                        }
                        await environments.reclaim(current.environmentId);
                      },
                      complete: async () => {
                        const completed = await completeWorkerWorkspaceTeardown({
                          placements,
                          turnClaim: reclaimClaim,
                          environmentId: current.environmentId,
                          ownerEpoch: current.activeOwnerEpoch,
                          move: moveIntent,
                        });
                        reportPlacementTransition(onTransition, completed);
                        return completed;
                      },
                    });
                  } finally {
                    if (
                      isExactAttachedEnvironment(environments.get(current.environmentId), current)
                    ) {
                      await quiescence.resume();
                    }
                  }
                },
              );
              if (reclaimed.state !== "local" && reclaimed.state !== "reclaimed") {
                throw new Error("Cloud worker teardown produced a nonterminal placement");
              }
              return reclaimed;
            } catch (failure) {
              if (failure instanceof AcceptedWorkspacePublicationIndeterminateError) {
                throw failure;
              }
              let error = failure;
              if (error instanceof WorkerTunnelOwnerDisconnectedError) {
                try {
                  const outcome = await environments.recoverDisconnectedNode(
                    current.environmentId,
                    current.activeOwnerEpoch,
                  );
                  if (outcome) {
                    error = new Error(
                      outcome === "retired"
                        ? "The cloud worker did not reconnect and its lease was retired. Send another message to continue from the last saved workspace."
                        : "The cloud worker reconnected. Retry Stop cloud worker.",
                    );
                  }
                } catch (cleanupError) {
                  error = new Error(
                    "Cloud worker cleanup is pending. Check provider connectivity and retry Stop cloud worker.",
                    { cause: cleanupError },
                  );
                }
              }
              const saveFailed =
                !moveIntent &&
                !(failure instanceof WorkerTunnelOwnerDisconnectedError) &&
                !(
                  failure instanceof WorkerWorkspaceFinalFenceError &&
                  failure.reclaimDisposition === "retry"
                ) &&
                !options.isShuttingDown?.() &&
                !wasAccepted();
              const discardConfirmed =
                stoppedGeneration !== undefined &&
                request.discardUnsaved?.expectedGeneration === stoppedGeneration;
              if (saveFailed && !discardConfirmed) {
                const resumed = await resumeUnsavedDeviceWorkspace(options, {
                  placement: current,
                  recovery,
                  error,
                  authorize: () => reauthorize?.(),
                }).catch((resumeError: unknown) => {
                  log.warn(
                    `Resuming a chat after a failed stop failed: ${boundedWorkerError(resumeError)}`,
                  );
                  return undefined;
                });
                if (resumed) {
                  reportPlacementTransition(onTransition, resumed);
                  throw error;
                }
              }
              if (saveFailed && discardConfirmed) {
                const released = await discardUnsavedDeviceWorkspace(options, {
                  placement: current,
                  recovery,
                  error,
                  assertCurrent: () => {
                    recovery.assertCurrent();
                    reauthorize?.();
                  },
                  authorize: () => reauthorize?.(),
                }).catch((releaseError: unknown) => {
                  log.warn(
                    `Stop with unsaved device files failed: ${boundedWorkerError(releaseError)}`,
                  );
                  return undefined;
                });
                if (released) {
                  reportPlacementTransition(onTransition, released);
                  return released;
                }
              }
              await cancelUnstagedFailedReclaim(
                error instanceof WorkerWorkspaceFinalFenceError &&
                  error.reclaimDisposition === "retry",
              ).catch(() => undefined);
              const pendingReclaimResult = await findPendingWorkerWorkspaceResult(
                placements,
                reclaimClaim,
              );
              if (pendingReclaimResult) {
                await placements.handoffWorkspaceResultRecovery(reclaimClaim);
                const environment = environments.get(current.environmentId);
                if (
                  environment?.state === "failed" &&
                  pendingReclaimResult.workspaceAcceptedAtMs === null &&
                  pendingReclaimResult.stagedResultRef === null &&
                  !(await hasWorkerWorkspaceResultRef({
                    root,
                    stagedResultRef: reclaimResultRef,
                  })) &&
                  !(await hasWorkerWorkspaceResultRef({
                    root,
                    stagedResultRef: preparedWorkerWorkspaceResultRef(reclaimResultRef),
                  })) &&
                  !(await placements.loadWorkspaceReconciliation(pendingReclaimResult))
                ) {
                  await placements.failWorkspaceResultAndReleaseTurn(pendingReclaimResult, error);
                }
              }
              throw error;
            }
          },
        );
      },
    });
  };
}
