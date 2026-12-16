import { readRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { assertParticipationWorkerExecution } from "../../agents/participation-ceiling.js";
import { withRequiredSessionPlacement } from "../../agents/session-placement-admission.js";
import type {
  PreparedSessionPlacementSandbox,
  SessionPlacementAdmissionProvider,
  SessionPlacementSandboxParams,
} from "../../agents/session-placement-admission.js";
import {
  composeSessionSourceAssertion,
  createDynamicSessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import { emitAgentRunStatusEvent } from "../../infra/agent-run-status-events.js";
import { markDiagnosticRunProgress } from "../../logging/diagnostic-run-activity.js";
import { getReplyOperationSessionReader } from "../../sessions/session-controller.state.js";
import { createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import { WORKER_ADMISSION_DEADLINE_MS } from "../../worker/worker-connection-contract.js";
import { StaleWorkerBuildError } from "./admission.js";
import { raceNodeWorkerOperation } from "./node-worker-abort.js";
import { isCurrentPlacementTurnClaim, sameWorkerSessionTurnClaim } from "./placement-record.js";
import type { WorkerSessionPlacementRecord, WorkerSessionTurnClaim } from "./placement-store.js";
import { matchesWorkerPlacementTarget } from "./placement-target.js";
import { ActiveTurnClaimError } from "./placement-turn-claims.js";
import { WorkerRuntimeRefreshPendingError } from "./provider-runtime-refresh.js";
import type { WorkerSessionWorkspace } from "./session-workspace.js";
import {
  WorkerRunnerCapacityError,
  WorkerRunnerUnavailableError,
  WorkerTunnelOwnerDisconnectedError,
} from "./tunnel-contract.js";
import {
  assertWorkerPlacementCompactionAllowed,
  admitWorkerTurn,
  claimWorkerTurn,
  createRequiredWorkerTurnAdmission,
  executeLocalTurn,
  hasWorkerResultToSettle,
  releaseClaimIfOwned,
  requireActivePlacement,
  resolvePlacementIdentity,
  resolveWorkerPlacementRuntimeOverride,
  waitForPendingWorkerResult,
  waitForInitialWorkerPlacement,
  waitForWorkerRuntimeRefresh,
} from "./worker-turn-admission.js";
import {
  failHandedOffTurn,
  prepareWorkerTurnFailure,
  WorkerTurnExecutionError,
  WorkerWorkspaceReconciliationError,
  type ActiveWorkerPlacement,
} from "./worker-turn-failure.js";
import type { WorkerTurnLauncherOptions } from "./worker-turn-launcher.types.js";
import * as workerTurnOwner from "./worker-turn-run-owner.js";
import { prepareWorkerTurnSandbox } from "./worker-turn-sandbox.js";
import { AcceptedWorkspacePublicationIndeterminateError } from "./workspace-accepted-publication.js";

const loadWorkerTurnExecution = createLazyRuntimeModule(() => import("./worker-turn-execution.js"));
const loadRemoteExecTurn = createLazyRuntimeModule(() => import("./workspace-result-finalize.js"));
const loadRetainedWorkerTurn = createLazyRuntimeModule(() => import("./worker-turn-retained.js"));

export function createWorkerSessionTurnPlacementProvider(options: WorkerTurnLauncherOptions) {
  const activeWorkerTurns = new Map<string, workerTurnOwner.ActiveWorkerTurn>();
  const requiredAdmission = createRequiredWorkerTurnAdmission(options);
  const provider: SessionPlacementAdmissionProvider & {
    prepareSandbox(params: SessionPlacementSandboxParams): Promise<PreparedSessionPlacementSandbox>;
  } = {
    withRequiredSession: options.withRequiredSession,
    usesWorkerInference: requiredAdmission.usesWorkerInference,
    resolveRuntimeOverride: (identity) =>
      resolveWorkerPlacementRuntimeOverride(options.placements, identity),
    resolvePlacementExecutionMode: async (identity) => {
      const projection = await options.placements.readProjection([identity.sessionId], {
        current: true,
      });
      const placement = projection.placements.get(identity.sessionId);
      return placement &&
        placement.state !== "local" &&
        (identity.agentId === undefined || placement.agentId === identity.agentId) &&
        (identity.sessionKey === undefined || placement.sessionKey === identity.sessionKey)
        ? placement.executionMode
        : undefined;
    },
    assertCompactionSuccessorAllowed: ({ currentTarget }) =>
      assertWorkerPlacementCompactionAllowed(options.placements.get(currentTarget.sessionId)),
    async recoverTerminalTurn(session, assertCurrent) {
      const active = activeWorkerTurns.get(session.sessionId);
      return active &&
        (!session.sessionKey || active.sessionKey === session.sessionKey) &&
        (!session.operation || active.operation === session.operation)
        ? await active.recoverTerminal?.(() => {
            assertCurrent?.();
            if (activeWorkerTurns.get(session.sessionId) !== active) {
              throw new Error("Terminal worker recovery lost its active run owner");
            }
          })
        : undefined;
    },
    prepareSandbox: (params) => prepareWorkerTurnSandbox(options, params),
    executeLocalTurn: (claim, runLocal, assertCurrent) => {
      requiredAdmission.assertLocalAllowed();
      return executeLocalTurn({
        claim,
        placements: options.placements,
        runLocal,
        assertCurrent,
      });
    },
    async executeTurn(claim, inputTurn, executeLocal, onAdmitted, assertRunCurrent) {
      const sessionlessModelRun = inputTurn.modelRun === true && !claim.sessionKey?.trim();
      if (!inputTurn.replyOperation && !sessionlessModelRun) {
        return await admitWorkerTurn(
          {
            placements: options.placements,
            claim,
            turn: inputTurn,
            runLocal: executeLocal,
            onAdmitted,
            assertCurrent: assertRunCurrent,
          },
          provider.executeTurn,
        );
      }
      const previous = activeWorkerTurns.get(claim.sessionId);
      const reply = await workerTurnOwner.prepareWorkerTurnReplyDelivery(previous, inputTurn);
      // The reply can arrive before workspace and context-engine settlement finish.
      const releaseExecution = inputTurn.replyOperation?.retainExecution();
      let releaseUnstartedProbe = inputTurn.releaseUnstartedProbe;
      const runLocal = () => {
        releaseUnstartedProbe = undefined;
        return executeLocal();
      };
      const execution = withRequiredSessionPlacement(
        claim,
        {
          config: inputTurn.config,
          assertCurrent: assertRunCurrent,
          signal: inputTurn.abortSignal,
        },
        async () => {
          const assertCurrent = composeSessionSourceAssertion(
            [assertRunCurrent],
            (assertSource) => {
              inputTurn.abortSignal?.throwIfAborted();
              assertSource();
            },
          );
          const runLocalTurn = (
            preparedPlacement?: Parameters<typeof executeLocalTurn>[0]["preparedPlacement"],
          ) =>
            executeLocalTurn({
              claim,
              placements: options.placements,
              runLocal,
              preparedPlacement,
              sessionReader: getReplyOperationSessionReader(inputTurn.replyOperation),
              assertCurrent,
            });
          const prepared = await options.placements.prepareRuntimeRefresh(claim.sessionId);
          try {
            assertCurrent();
            prepared.assertCurrent();
          } catch (error) {
            prepared.release();
            throw error;
          }
          const current = prepared.placement;
          if (!current && inputTurn.modelRun === true && !claim.sessionKey?.trim()) {
            prepared.release();
            return await runLocal();
          }
          if (!current || current.state === "local") {
            return await runLocalTurn(prepared);
          }
          prepared.release();
          assertParticipationWorkerExecution(
            readRunOperatorAuthority(inputTurn)?.participationCeiling,
          );
          let identity = resolvePlacementIdentity(claim, current);
          const reportProvisioning = () =>
            emitAgentRunStatusEvent({
              runId: claim.runId,
              phase: "provisioning_environment",
              sessionKey: identity.sessionKey,
              agentId: identity.agentId,
            });
          let initialSetup: Awaited<ReturnType<typeof waitForInitialWorkerPlacement>> | undefined;
          await using _ = { [Symbol.asyncDispose]: async () => initialSetup?.release() };
          // Every admission wait retains the caller's authority, not only initial setup.
          const initialSetupSource = createDynamicSessionSourceAssertion(
            () => initialSetup?.assertCurrent,
            () => {
              throw new Error("Worker setup ended during turn admission. Start a new turn.");
            },
          );
          const assertAdmissionCurrent = composeSessionSourceAssertion(
            [assertRunCurrent, initialSetupSource],
            (assertSources) => {
              inputTurn.abortSignal?.throwIfAborted();
              assertSources();
            },
          );
          // An admission wait ends without authority; retry from the durable placement.
          const readRoutablePlacement = async (message: string, cause?: unknown) => {
            const refreshed = await options.placements.getAsync(identity.sessionId);
            assertAdmissionCurrent();
            if (!refreshed) {
              throw new Error(message, cause === undefined ? undefined : { cause });
            }
            return refreshed;
          };
          let placement: ActiveWorkerPlacement;
          let turnClaim: WorkerSessionTurnClaim;
          let recoveredAdmission = false;
          let admissionReported = false;
          let userMessagePersisted = inputTurn.suppressNextUserMessagePersistence === true;
          // Initial placement and result facts share one read. Admission waits discard
          // that preparation; the claim transaction still checks current ownership.
          let preparedResultPending: boolean | undefined = Boolean(
            prepared.pendingResult &&
            (prepared.pendingResult.runId !== claim.runId || !current.turnClaim),
          );
          let routablePlacement: WorkerSessionPlacementRecord = current;
          for (;;) {
            if (routablePlacement.state === "local") {
              return await runLocalTurn();
            }
            // Remote-exec temporarily updates the caller's prompt for attachments.
            let turn = inputTurn;
            assertAdmissionCurrent();
            if (
              ["requested", "provisioning", "syncing", "starting"].includes(routablePlacement.state)
            ) {
              if (!options.waitForInitialPlacement) {
                throw new Error(
                  "Worker setup has no live dispatch owner. Wait for recovery or explicitly retry setup.",
                );
              }
              reportProvisioning();
              preparedResultPending = undefined;
              const ready = await waitForInitialWorkerPlacement({
                placements: options.placements,
                placement: routablePlacement,
                turn,
                wait: options.waitForInitialPlacement,
                assertRunCurrent,
              });
              routablePlacement = ready.placement;
              const previousSetup = initialSetup;
              initialSetup = ready;
              await previousSetup?.release();
            }
            if (
              routablePlacement.state === "reclaimed" ||
              (routablePlacement.state === "failed" && routablePlacement.activeOwnerEpoch !== null)
            ) {
              reportProvisioning();
              preparedResultPending = undefined;
              routablePlacement = await options.redispatchPlacement(routablePlacement, {
                assertCurrent: assertAdmissionCurrent,
                signal: inputTurn.abortSignal,
              });
              assertAdmissionCurrent();
              identity = resolvePlacementIdentity(
                { ...claim, agentId: identity.agentId, sessionKey: identity.sessionKey },
                routablePlacement,
              );
            }
            const resultPending =
              preparedResultPending ??
              (await hasWorkerResultToSettle(options.placements, identity.sessionId, claim.runId));
            preparedResultPending = undefined;
            if (resultPending) {
              await waitForPendingWorkerResult({
                placements: options.placements,
                sessionId: identity.sessionId,
                ...(turn.abortSignal ? { signal: turn.abortSignal } : {}),
              });
              routablePlacement = await readRoutablePlacement(
                "Cloud worker placement disappeared after workspace reconciliation",
              );
              continue;
            }
            placement = requireActivePlacement(routablePlacement);
            const environmentId = placement.environmentId;
            const refresh = options.environments.readRuntimeRefresh?.(environmentId);
            if (refresh) {
              reportProvisioning();
              await waitForWorkerRuntimeRefresh({
                refresh,
                ...(turn.abortSignal ? { signal: turn.abortSignal } : {}),
                timeoutMs: turn.timeoutMs,
                onProgress: () => {
                  turn.replyOperation?.watchdog.progress("transport", "worker:runtime_refresh");
                  markDiagnosticRunProgress({
                    sessionId: identity.sessionId,
                    sessionKey: identity.sessionKey,
                    runId: claim.runId,
                    reason: "worker:runtime_refresh",
                  });
                },
              });
              routablePlacement = await readRoutablePlacement(
                "Cloud worker placement disappeared while waiting for runtime refresh",
              );
              continue;
            }
            // A live compute window does not attest the current Gateway build.
            const retained = options.environments.get(environmentId)?.retention
              ? await (
                  await loadRetainedWorkerTurn()
                ).prepareRetainedWorkerTurn({
                  options,
                  placement,
                  turn,
                  assertCurrent: assertAdmissionCurrent,
                })
              : undefined;
            if (retained) {
              placement = retained.placement;
            }
            const assertClaimCurrent = () => {
              assertAdmissionCurrent();
              retained?.assertCurrent();
              if (options.environments.readRuntimeRefresh?.(environmentId)) {
                throw new WorkerRuntimeRefreshPendingError(
                  "Worker runtime refresh started during turn admission",
                );
              }
            };
            const remoteExec = placement.executionMode === "remote-exec";
            let admitted: Awaited<ReturnType<typeof claimWorkerTurn>>;
            try {
              admitted = await claimWorkerTurn({
                placements: options.placements,
                environments: options.environments,
                identity,
                placement,
                runId: claim.runId,
                assertCurrent: assertClaimCurrent,
                isCancellationRequested: (activeClaim) => {
                  const active = activeWorkerTurns.get(activeClaim.sessionId);
                  return Boolean(
                    active?.signal?.aborted &&
                    sameWorkerSessionTurnClaim(active.claim, activeClaim),
                  );
                },
                ...(turn.abortSignal ? { signal: turn.abortSignal } : {}),
              });
            } catch (error) {
              const refreshing = error instanceof WorkerRuntimeRefreshPendingError;
              if (!refreshing) {
                if (
                  !remoteExec ||
                  !(error instanceof ActiveTurnClaimError) ||
                  !(await hasWorkerResultToSettle(
                    options.placements,
                    identity.sessionId,
                    claim.runId,
                  ))
                ) {
                  throw error;
                }
                await waitForPendingWorkerResult({
                  placements: options.placements,
                  sessionId: identity.sessionId,
                  ...(turn.abortSignal ? { signal: turn.abortSignal } : {}),
                });
              }
              routablePlacement = await readRoutablePlacement(
                refreshing
                  ? "Cloud worker placement disappeared during runtime refresh admission"
                  : "Cloud worker placement disappeared after workspace reconciliation",
                error,
              );
              continue;
            } finally {
              await retained?.release();
            }
            if (!admitted) {
              routablePlacement = await readRoutablePlacement(
                "Cloud worker placement disappeared after workspace reconciliation",
              );
              continue;
            }
            placement = admitted.placement;
            turnClaim = admitted.turnClaim;
            let activeWorkerTurn: workerTurnOwner.ActiveWorkerTurn | undefined;
            let handedOff = false;
            let terminalReceiptRequired = false;
            let terminalAtMs: number | undefined;
            let workspaceResolutionFailed = false;
            try {
              if (!remoteExec) {
                activeWorkerTurn = await workerTurnOwner.createWorkerTurnRunOwner({
                  placements: options.placements,
                  claim: turnClaim,
                  sessionKey: placement.sessionKey,
                  turn,
                  isReplyDelivered: reply.isDelivered,
                  assertCurrent: assertAdmissionCurrent,
                });
                activeWorkerTurn.signal.throwIfAborted();
                turn = {
                  ...turn,
                  abortSignal: activeWorkerTurn.signal,
                  ...(userMessagePersisted ? { suppressNextUserMessagePersistence: true } : {}),
                  onUserMessagePersisted: (message) => {
                    userMessagePersisted = true;
                    inputTurn.onUserMessagePersisted?.(message);
                  },
                };
                activeWorkerTurns.set(turnClaim.sessionId, activeWorkerTurn);
              }
              using placementReadCleanup = new DisposableStack();
              const placementRead = await options.placements.prepareSessionPlacement(
                turnClaim.sessionId,
              );
              placementReadCleanup.defer(placementRead.release);
              const readPreparedPlacement = (assertAdmission: () => void) => {
                turn.abortSignal?.throwIfAborted();
                assertAdmission();
                const preparedPlacement = placementRead.current();
                requiredAdmission.assertCurrent(preparedPlacement);
                if (
                  preparedPlacement?.state !== "active" ||
                  preparedPlacement.executionMode !== placement.executionMode ||
                  !matchesWorkerPlacementTarget(preparedPlacement, placement) ||
                  !isCurrentPlacementTurnClaim(preparedPlacement, turnClaim)
                ) {
                  throw new Error("Worker placement changed while loading turn execution");
                }
                return preparedPlacement;
              };
              const assertPreparationCurrent = Object.assign(
                () => readPreparedPlacement(assertAdmissionCurrent),
                composeSessionSourceAssertion([assertAdmissionCurrent], readPreparedPlacement),
              );
              assertPreparationCurrent();
              // Worker-turn has a cancellation owner as soon as its durable run owner exists.
              // Remote-exec keeps the queued owner until the tunnel accepts process custody.
              if (!remoteExec && !admissionReported) {
                onAdmitted?.();
                admissionReported = true;
              }
              assertPreparationCurrent();
              // These preparations only read/resolve facts. Cancellation may stop
              // waiting, but no late result can enter execution after the exact owner closes.
              let workspace: WorkerSessionWorkspace;
              try {
                workspace = await raceNodeWorkerOperation(
                  options.resolveWorkspace(identity),
                  turn.abortSignal,
                );
              } catch (error) {
                workspaceResolutionFailed = true;
                await releaseClaimIfOwned(options.placements, turnClaim);
                throw error;
              }
              placement = assertPreparationCurrent();
              const execute = remoteExec
                ? (await raceNodeWorkerOperation(loadRemoteExecTurn(), turn.abortSignal))
                    .executeRemoteExecTurn
                : (await raceNodeWorkerOperation(loadWorkerTurnExecution(), turn.abortSignal))
                    .executeWorkerTurn;
              const { withWorkerTurnTranscriptDatabase } =
                await import("./worker-turn-transcript-target.js");
              assertPreparationCurrent();
              const executionOptions = {
                environments: options.environments,
                onHandoff: (custody?: { requiresTerminalReceipt: true }) => {
                  handedOff = true;
                  // Remote-exec hands off the workspace before it starts local inference.
                  if (!remoteExec) {
                    releaseUnstartedProbe = undefined;
                  }
                  terminalReceiptRequired = custody?.requiresTerminalReceipt === true;
                  activeWorkerTurn?.beginExecution();
                  if (!admissionReported) {
                    onAdmitted?.();
                    admissionReported = true;
                  }
                },
                onTerminal: () => {
                  terminalAtMs = Date.now();
                },
                onReply: reply.deliver,
                placement,
                placements: options.placements,
                workspace,
                prepareAcceptedWorkspacePublication: options.prepareAcceptedWorkspacePublication,
                publishAcceptedWorkspace: options.publishAcceptedWorkspace,
                workspaceOperations: options.workspaceOperations,
                turn,
                turnClaim,
                runLocal,
                assertRunCurrent: remoteExec ? assertCurrent : assertPreparationCurrent,
              };
              return await withWorkerTurnTranscriptDatabase(
                turn,
                {
                  assertCurrent: assertPreparationCurrent,
                  prepareAuthority: () => options.placements.prepareTurnClaimAuthority(turnClaim),
                  signal: turn.abortSignal,
                },
                () => execute(executionOptions),
              );
            } catch (error) {
              if (!handedOff && error instanceof WorkerRunnerUnavailableError) {
                error.providerDispatchStarted = false;
              }
              if (
                workspaceResolutionFailed ||
                error instanceof AcceptedWorkspacePublicationIndeterminateError
              ) {
                throw error;
              }
              const disconnectedBeforeHandoff =
                !handedOff &&
                (error instanceof WorkerTunnelOwnerDisconnectedError ||
                  error instanceof WorkerRunnerUnavailableError);
              if (
                error instanceof StaleWorkerBuildError ||
                error instanceof WorkerRuntimeRefreshPendingError ||
                disconnectedBeforeHandoff
              ) {
                const pendingResults = await options.placements.listPendingWorkspaceResultsAsync(
                  placement.sessionId,
                );
                const canRecoverAdmission =
                  !handedOff &&
                  options.placements.validateTurnClaim(turnClaim) &&
                  !pendingResults.some((pending) => pending.sessionId === placement.sessionId);
                if (canRecoverAdmission) {
                  // This claim never launched work. Release it so runtime refresh does not
                  // mistake admission for an executing turn that must finish first.
                  try {
                    assertAdmissionCurrent();
                    turn.abortSignal?.throwIfAborted();
                  } finally {
                    await releaseClaimIfOwned(options.placements, turnClaim);
                  }
                  assertAdmissionCurrent();
                  turn.abortSignal?.throwIfAborted();
                  // Reconciliation may supersede the placement captured by initial setup.
                  await initialSetup?.release();
                  initialSetup = undefined;
                  if (!recoveredAdmission) {
                    const waitTimeoutMs = Math.min(WORKER_ADMISSION_DEADLINE_MS, turn.timeoutMs);
                    if (waitTimeoutMs <= 0) {
                      const unavailable = new WorkerRunnerUnavailableError();
                      unavailable.providerDispatchStarted = false;
                      throw unavailable;
                    }
                    const reconnect = new AbortController();
                    const reconnectSignal = turn.abortSignal
                      ? AbortSignal.any([turn.abortSignal, reconnect.signal])
                      : reconnect.signal;
                    const timeout = setTimeout(() => {
                      const unavailable = new WorkerRunnerUnavailableError();
                      unavailable.providerDispatchStarted = false;
                      reconnect.abort(unavailable);
                    }, waitTimeoutMs).unref();
                    try {
                      const admissionFacts = await options.placements.prepareRuntimeRefresh(
                        placement.sessionId,
                      );
                      try {
                        markDiagnosticRunProgress({
                          sessionId: placement.sessionId,
                          sessionKey: identity.sessionKey,
                          runId: claim.runId,
                          reason: "worker:runtime_refresh",
                        });
                        reportProvisioning();
                        await options.waitForAdmissionNode({
                          placement,
                          signal: reconnectSignal,
                          assertCurrent: () => {
                            reconnectSignal.throwIfAborted();
                            assertAdmissionCurrent();
                            admissionFacts.assertCurrent();
                            const waitingPlacement = options.placements.get(placement.sessionId);
                            if (
                              !matchesWorkerPlacementTarget(waitingPlacement, placement) ||
                              waitingPlacement?.turnClaim ||
                              waitingPlacement?.sessionKey !== identity.sessionKey ||
                              waitingPlacement?.agentId !== identity.agentId ||
                              waitingPlacement?.executionMode !== placement.executionMode ||
                              admissionFacts.pendingResult
                            ) {
                              throw new Error(
                                "Worker placement changed while waiting for node admission",
                                { cause: error },
                              );
                            }
                          },
                        });
                      } finally {
                        admissionFacts.release();
                      }
                    } finally {
                      clearTimeout(timeout);
                    }
                  }
                }
                if (!disconnectedBeforeHandoff) {
                  await options.reconcileActivePlacement(placement.environmentId);
                }
                const reconciled = await options.placements.getAsync(placement.sessionId);
                if (canRecoverAdmission) {
                  assertAdmissionCurrent();
                  turn.abortSignal?.throwIfAborted();
                }
                const refreshedInPlace =
                  reconciled?.state === "active" &&
                  matchesWorkerPlacementTarget(reconciled, placement) &&
                  reconciled.turnClaim === null &&
                  (disconnectedBeforeHandoff ||
                    reconciled.workerBundleHash !== placement.workerBundleHash) &&
                  reconciled.remoteWorkspaceDir === placement.remoteWorkspaceDir;
                const reclaimedSameOwner =
                  reconciled?.state === "reclaimed" &&
                  reconciled.environmentId === placement.environmentId &&
                  reconciled.activeOwnerEpoch === placement.activeOwnerEpoch &&
                  reconciled.generation === placement.generation + 3;
                if (
                  canRecoverAdmission &&
                  !recoveredAdmission &&
                  (refreshedInPlace || reclaimedSameOwner) &&
                  reconciled.executionMode === placement.executionMode &&
                  reconciled.agentId === identity.agentId &&
                  reconciled.sessionKey === identity.sessionKey
                ) {
                  assertAdmissionCurrent();
                  recoveredAdmission = true;
                  routablePlacement = reconciled;
                  continue;
                }
                if (canRecoverAdmission && reconciled?.state === "reclaimed") {
                  throw error;
                }
                if (reconciled) {
                  requireActivePlacement(reconciled);
                }
              }
              await prepareWorkerTurnFailure(
                options,
                placement,
                { ...identity, ...turnClaim },
                error,
                assertCurrent,
                turn.abortSignal,
                handedOff && !remoteExec ? options.persistAbandonedPartial : undefined,
              );
              if (
                error instanceof WorkerRunnerCapacityError ||
                (error instanceof WorkerRunnerUnavailableError && !handedOff) ||
                // An unconfirmed node cancellation must retain the teardown fence,
                // not reopen a reusable placement while its process may still run.
                (!remoteExec &&
                  handedOff &&
                  turn.abortSignal?.aborted &&
                  (!terminalReceiptRequired || terminalAtMs !== undefined)) ||
                // Recovery precedes launch; only this admission claim belongs to the attempt.
                (error instanceof WorkerWorkspaceReconciliationError && !handedOff) ||
                (error instanceof WorkerTurnExecutionError &&
                  options.placements.validateTurnClaim(turnClaim))
              ) {
                await releaseClaimIfOwned(options.placements, turnClaim);
                throw error;
              }
              const settledPlacement = await options.placements.getAsync(turnClaim.sessionId);
              if (
                (remoteExec || error instanceof WorkerTurnExecutionError) &&
                settledPlacement?.state === "active" &&
                settledPlacement.environmentId === placement.environmentId &&
                settledPlacement.activeOwnerEpoch === placement.activeOwnerEpoch &&
                settledPlacement.turnClaim === null
              ) {
                // Reconciliation already released this turn. Neither runtime's model
                // error may turn its reusable placement into box teardown.
                throw error;
              }
              if (handedOff) {
                const terminalOwner = activeWorkerTurn;
                await failHandedOffTurn({
                  environments: options.environments,
                  placements: options.placements,
                  placement,
                  turnClaim,
                  error,
                  terminal:
                    terminalOwner && terminalAtMs !== undefined
                      ? {
                          observedAtMs: terminalAtMs,
                          registerRecovery: (recover) => {
                            terminalOwner.recoverTerminal = recover;
                          },
                        }
                      : undefined,
                });
              } else {
                await releaseClaimIfOwned(options.placements, turnClaim);
              }
              throw error;
            } finally {
              activeWorkerTurn?.dispose();
              if (
                activeWorkerTurn &&
                activeWorkerTurns.get(turnClaim.sessionId) === activeWorkerTurn
              ) {
                activeWorkerTurns.delete(turnClaim.sessionId);
              }
            }
          }
        },
      )
        .catch((error: unknown) => {
          // A disconnected worker can also fail after handoff, when it may have called the provider.
          releaseUnstartedProbe?.();
          throw error;
        })
        .finally(() => releaseExecution?.());
      return await reply.wait(execution);
    },
  };
  return provider;
}
