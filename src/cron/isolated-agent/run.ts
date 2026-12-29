import { randomUUID } from "node:crypto";
import { retireSessionMcpRuntime } from "../../agents/agent-bundle-mcp-tools.js";
import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import { readAgentTerminalSnapshot } from "../../agents/agent-terminal-snapshot.js";
import { resolveDiagnosticModelResponse } from "../../agents/diagnostic-model-response.js";
import { findErrorProperty, isFailoverError } from "../../agents/failover/error.js";
import {
  createPreparedModelRuntimeSnapshotBorrow,
  withPreparedModelRuntimePluginGenerationScope,
} from "../../agents/prepared-model-runtime-generation-scope.js";
import {
  createAgentRunDirectAbortError,
  isAgentRunDirectAbortReason,
  isAgentRunRestartAbortReason,
  readAgentRunAbortCause,
  resolveAgentRunErrorLifecycleFields,
} from "../../agents/run-termination.js";
import { createAgentLifecycleTerminalBackstop } from "../../auto-reply/reply/agent-lifecycle-terminal.js";
import { cleanupBrowserSessionsForLifecycleEnd } from "../../browser-lifecycle-cleanup.js";
import { selectLiveRuntimeConfig } from "../../config/runtime-snapshot.js";
import {
  assertAgentRunLifecycleGenerationCurrent,
  getAgentEventLifecycleGeneration,
  withAgentRunLifecycleGeneration,
} from "../../infra/agent-events.js";
import { consumeCronNextCheckProposal } from "../../infra/agent-run-registry.automation.js";
import {
  claimAgentRunContext,
  getAgentRunContext,
  releaseAgentRunContext,
} from "../../infra/agent-run-registry.js";
import { isDiagnosticsEnabled, runWithCronJobDiagnostics } from "../../infra/diagnostic-events.js";
import { resolveDiagnosticModelContentCapturePolicy } from "../../infra/diagnostic-llm-content.js";
import {
  createDiagnosticTraceContextFromActiveScope,
  runWithDiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import { isFastTestRuntimeEnv } from "../../infra/env.js";
import { isOperatorAuthorityUnavailable } from "../../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../../infra/restart-recovery-errors.js";
import {
  logMessageDispatchCompleted,
  logMessageDispatchStarted,
} from "../../logging/diagnostic.js";
import { createDiagnosticMessageLifecycle } from "../../logging/message-lifecycle.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { isCommandLaneTaskTimeoutError } from "../../process/command-queue.js";
import { CommandLane } from "../../process/lanes.js";
import { getCurrentSessionControllerOwner } from "../../sessions/session-controller.lifecycle.js";
import { finishReplyOperationBackend } from "../../sessions/session-controller.state.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { isCronWithinActiveHours } from "../active-hours.js";
import { shouldResolveCronChatTarget } from "../delivery-target-validation.js";
import { isCronExecutionIdle } from "../execution-idle.js";
import { resolveCronOwnerTransferRecoveryError } from "../human-owner.js";
import { cronCreatorChannelRefusal, CronOperatorSourceError } from "../operator-source-error.js";
import { resolveCronRateLimitResetAt } from "../rate-limit-reset.js";
import { resolveCronAuthRecovery } from "../run-auth-recovery.js";
import { CronSessionLifecycleClaimError } from "../run-authority.js";
import { createCronRunDiagnosticsFromError, mergeCronRunDiagnostics } from "../run-diagnostics.js";
import {
  resolveCronAgentErrorClassification,
  resolveCronAgentTerminalOutcome,
} from "../run-error-reason.js";
import {
  MissingCronCreatorChannelError,
  normalizeCronScheduledToolCallerOrigin,
} from "../scheduled-tool-policy.js";
import {
  normalizeCronRunErrorText,
  resolveCronAbortReasonText,
} from "../service/execution-errors.js";
import { isCronOneShotContinuationJob } from "../service/one-shot-schedule.js";
import type { CronAgentExecutionPhaseUpdate, CronRunErrorClassification } from "../types.js";
import { classifyLearningThroughput } from "./learning-throughput.js";
import type { CronRunExecutionParams } from "./run-execution.types.js";
import {
  finalizeCronRun,
  resolveCronRecoveryClassification,
  resolveCronRecoveryFailureDetail,
} from "./run-finalize.js";
import { prepareCronRunContext } from "./run-prepare-context.js";
import type { RunCronAgentTurnParams } from "./run-prepare-runtime.js";
import type { PreparedCronRunContext } from "./run-prepare.js";
import type { MutableCronSession } from "./run-session-state.js";
import { CronTokenBudgetReachedError, createCronRunTokenBudget } from "./run-token-budget.js";
import { applyCronRunUsage, recordCronRunUsage } from "./run-usage.js";
import { logWarn } from "./run.runtime.js";
import type { CronCompletedPromptRun, RunCronAgentTurnResult } from "./run.types.js";
import { cleanupCronRunSessionAfterRun } from "./session-cleanup.js";

const cronExecutorRuntimeLoader = createLazyImportLoader(() => import("./run-executor.runtime.js"));

async function disposeCronRunContext(params: {
  runId: string;
  sessionId: string;
  cronSession: MutableCronSession;
  ownsSessionRuntime: boolean;
  runContextOwnerToken?: string;
}): Promise<void> {
  releaseAgentRunContext(params.runId, params.runContextOwnerToken);
  if (params.ownsSessionRuntime) {
    await retireSessionMcpRuntime({
      sessionId: params.sessionId,
      reason: "isolated-cron-dispose",
      onError: (error, sid) => {
        logWarn(
          `[cron] Failed to retire MCP runtime during isolated cron dispose ${sid}: ${String(error)}`,
        );
      },
    }).catch(() => {});
  }
  params.cronSession.store = {};
}

export async function runCronIsolatedAgentTurn(
  params: RunCronAgentTurnParams,
): Promise<RunCronAgentTurnResult> {
  return await runWithDiagnosticTraceContext(createDiagnosticTraceContextFromActiveScope(), () =>
    runCronIsolatedAgentTurnInTrace(params),
  );
}

async function runCronIsolatedAgentTurnInTrace(
  params: RunCronAgentTurnParams,
): Promise<RunCronAgentTurnResult> {
  params.assertCurrent?.();
  const ownerTransferError = resolveCronOwnerTransferRecoveryError(params.job);
  if (ownerTransferError) {
    return { status: "error", error: ownerTransferError };
  }
  const admittedLifecycleGeneration = getAgentEventLifecycleGeneration();
  const upstreamAbortSignal = params.abortSignal ?? params.signal;
  const lifecycleAbortController = new AbortController();
  const abortSignal = upstreamAbortSignal
    ? AbortSignal.any([upstreamAbortSignal, lifecycleAbortController.signal])
    : lifecycleAbortController.signal;
  const tokenBudget = createCronRunTokenBudget({
    tokenBudget:
      params.job.payload.kind === "agentTurn" ? params.job.payload.tokenBudget : undefined,
    stop: (error) => {
      if (!abortSignal.aborted) {
        lifecycleAbortController.abort(error);
      }
    },
  });
  const tokenBudgetReached = () =>
    lifecycleAbortController.signal.reason instanceof CronTokenBudgetReachedError
      ? lifecycleAbortController.signal.reason
      : undefined;
  const isAborted = () => abortSignal?.aborted ?? false;
  const abortReason = () =>
    resolveCronAbortReasonText(abortSignal?.reason) ?? "cron: job execution timed out";
  const isFastTestEnv = isFastTestRuntimeEnv();
  let preparation: Awaited<ReturnType<typeof prepareCronRunContext>>;
  try {
    preparation = await prepareCronRunContext({
      input: { ...params, abortSignal },
      isFastTestEnv,
      onLifecycleInterrupt: (reason) => {
        const error =
          reason instanceof Error
            ? reason
            : createAgentRunDirectAbortError(readAgentRunAbortCause(reason));
        if (!abortSignal.aborted && isAgentRunDirectAbortReason(error)) {
          params.onSessionAbort?.(error);
        }
        lifecycleAbortController.abort(error);
      },
      runPrepared: runPreparedCronTurn,
    });
  } catch (err) {
    if (err instanceof CronOperatorSourceError) {
      return {
        status: "error",
        error: err.message,
        errorClassification: { kind: "permanent" },
        executionStarted: false,
        admissionDisposition: "rejected",
      };
    }
    if (
      isOperatorAuthorityUnavailable(err) ||
      (err instanceof GatewayDispatchUnavailableError && err.retryable)
    ) {
      return {
        status: "error",
        error: normalizeCronRunErrorText(err),
        executionStarted: false,
        errorClassification: { kind: "reason", reason: "server_error" },
      };
    }
    if (err instanceof CronSessionLifecycleClaimError) {
      return {
        status: "error",
        error: err.message,
        errorClassification: { kind: "session-conflict" },
        executionStarted: false,
        admissionDisposition: err.admissionDisposition,
      };
    }
    if (
      lifecycleAbortController.signal.aborted &&
      !isAgentRunRestartAbortReason(lifecycleAbortController.signal.reason)
    ) {
      return {
        status: "error",
        error: abortReason(),
        errorClassification: { kind: "aborted" },
        executionStarted: false,
      };
    }
    throw err;
  }
  if (!preparation.ok) {
    return { ...preparation.result, admissionDisposition: "rejected" };
  }
  if (preparation.completed) {
    return preparation.completed;
  }
  throw new Error("Cron controller invocation completed without a run result");

  async function runPreparedCronTurn(
    context: PreparedCronRunContext,
  ): Promise<RunCronAgentTurnResult> {
    const preparedRuntimeLease = context.preparedModelRuntimeLease;
    const prepared = { context };
    await using _ = {
      [Symbol.asyncDispose]: async () => {
        await prepared.context.workspaceLease?.release();
      },
    };
    const snapshotBorrow = createPreparedModelRuntimeSnapshotBorrow(preparedRuntimeLease.snapshot);
    try {
      const cronJob = { id: params.job.id, name: params.job.displayName };
      const ownsHarness = (runId: string) =>
        getAgentRunContext(runId)?.cronRunsByJobId?.has(cronJob.id) === true;
      const runTurn: typeof withPreparedModelRuntimePluginGenerationScope = (
        generation,
        run,
        borrow,
      ) =>
        preparedRuntimeLease.run(() =>
          runWithCronJobDiagnostics(cronJob, ownsHarness, () =>
            withPreparedModelRuntimePluginGenerationScope(generation, run, borrow),
          ),
        );
      return await runTurn(
        preparedRuntimeLease.pluginGeneration,
        () =>
          withPluginRuntimeGenerationScope(preparedRuntimeLease.snapshot, async () => {
            const runId = randomUUID();
            const initialSessionId = prepared.context.cronSession.sessionEntry.sessionId;
            const ownsSessionRuntime = params.job.sessionTarget === "isolated";
            let runContextOwnerToken: string | undefined;
            let runLifecycleGeneration = admittedLifecycleGeneration;
            let executionStarted = false;
            const assertInvocationCurrent = () => {
              params.assertCurrent?.();
              abortSignal.throwIfAborted();
              assertAgentRunLifecycleGenerationCurrent(admittedLifecycleGeneration);
              if (!prepared.context.sessionPreparationEffect.isActive()) {
                throw new Error("Automation run owner is closed");
              }
            };
            const resolveExecutionStartedMetadata = () =>
              executionStarted
                ? { executionStarted: true }
                : { executionStarted: false, providerStarted: false };
            let admissionDeferredReason: "busy" | "active-hours" | undefined;
            const ownReplyOperation = getCurrentSessionControllerOwner();
            const resolveRecoveryClassification = (includePendingTools = false) =>
              resolveCronRecoveryClassification(ownReplyOperation, { includePendingTools });
            const resolveStartDeferral = (): "busy" | "active-hours" | undefined => {
              const cfg = selectLiveRuntimeConfig(params.cfg);
              if (
                !isCronWithinActiveHours(
                  params.job.activeHours,
                  Date.now(),
                  cfg.agents?.defaults?.userTimezone,
                )
              ) {
                return "active-hours";
              }
              return params.job.idleOnly &&
                !isCronExecutionIdle(
                  cfg,
                  params.job,
                  prepared.context.agentId,
                  prepared.context.runSessionKey,
                  ownReplyOperation,
                )
                ? "busy"
                : undefined;
            };
            const awaitStartPolicy = async (onAdmitted?: () => void) => {
              assertInvocationCurrent();
              let deferral = resolveStartDeferral();
              while (deferral === "busy" && params.waitForIdle) {
                await params.waitForIdle(
                  prepared.context.runSessionKey,
                  abortSignal,
                  ownReplyOperation,
                );
                assertInvocationCurrent();
                deferral = resolveStartDeferral();
              }
              if (!deferral) {
                onAdmitted?.();
              }
              return deferral;
            };
            const deferredResult = (reason: "busy" | "active-hours") =>
              prepared.context.withRunSession({
                status: "skipped",
                executionStarted: false,
                admissionDeferred: true,
                admissionDeferredReason: reason,
                summary:
                  "Automation admission deferred by its current window or foreground activity",
              });
            const notifyExecutionStarted = async (info?: {
              lifecycleGeneration?: string;
              isFallback?: boolean;
              provider?: string;
              model?: string;
            }) => {
              assertInvocationCurrent();
              const markStarted = () => {
                executionStarted = true;
                if (info?.lifecycleGeneration) {
                  runLifecycleGeneration = info.lifecycleGeneration;
                }
                params.onExecutionStarted?.({
                  jobId: params.job.id,
                  agentId: prepared.context.agentId,
                  sessionId: prepared.context.currentRunSessionId(),
                  sessionKey: prepared.context.runSessionKey,
                  runId,
                  ...(info?.isFallback === true ? { isFallback: true } : {}),
                  phase: "runner_entered",
                  provider: info?.provider ?? prepared.context.liveSelection.provider,
                  model: info?.model ?? prepared.context.liveSelection.model,
                });
              };
              if (executionStarted) {
                markStarted();
                return;
              }
              const deferral = await awaitStartPolicy(markStarted);
              if (deferral) {
                admissionDeferredReason = deferral;
                const error = new Error(
                  "Automation admission deferred by its current window or foreground activity",
                );
                lifecycleAbortController.abort(error);
                throw error;
              }
            };
            const notifyExecutionPhase = (
              info: Pick<CronAgentExecutionPhaseUpdate, "phase"> &
                Partial<Omit<CronAgentExecutionPhaseUpdate, "jobId" | "phase">>,
            ) => {
              if (info.phase === "model_call_started" || info.phase === "tool_execution_started") {
                tokenBudget?.noteStepStarted();
              }
              params.onExecutionPhase?.({
                jobId: params.job.id,
                agentId: prepared.context.agentId,
                sessionId: prepared.context.currentRunSessionId(),
                sessionKey: prepared.context.runSessionKey,
                provider: prepared.context.liveSelection.provider,
                model: prepared.context.liveSelection.model,
                ...info,
              });
            };

            const turnStartedAtMs = Date.now();
            const diagnosticsEnabled = isDiagnosticsEnabled(params.cfg);
            const messageLifecycle = (() => {
              try {
                const lifecycle = createDiagnosticMessageLifecycle({
                  enabled: diagnosticsEnabled,
                  sessionId: prepared.context.runSessionId,
                  sessionKey: prepared.context.runSessionKey,
                  agentId: prepared.context.agentId,
                  channel: "cron",
                  source: "cron-isolated",
                  startedAtMs: turnStartedAtMs,
                  trackSessionState: true,
                });
                lifecycle.markProcessing();
                if (diagnosticsEnabled) {
                  logMessageDispatchStarted({
                    sessionId: prepared.context.runSessionId,
                    sessionKey: prepared.context.runSessionKey,
                    channel: "cron",
                    source: "cron-isolated",
                  });
                }
                return lifecycle;
              } catch (error) {
                prepared.context.sessionPreparationEffect.release();
                throw error;
              }
            })();

            let outcome: "completed" | "error" = "completed";
            let outcomeError: string | undefined;
            let interruptedByRestart = false;
            let finalModelResponse: string | undefined;
            let cronRunSessionCleanupHandled = false;
            let latestPromptDenial: CronCompletedPromptRun["carriedExecDenial"];
            let completedPromptRuns: readonly CronCompletedPromptRun[] = [];
            let hadPotentialSideEffects = false;
            let promptAdmission:
              | Parameters<CronRunExecutionParams["onPromptAdmission"]>[0]
              | undefined;
            let usage: RunCronAgentTurnResult["usage"];
            let usageSettlement: Promise<void> | undefined;
            let basePersisted = false;
            const settleUsage = async (contextTokens?: number) => {
              usageSettlement ??= (async () => {
                usage = applyCronRunUsage(prepared.context, completedPromptRuns);
                await recordCronRunUsage({
                  prepared: prepared.context,
                  runs: completedPromptRuns,
                  contextTokens,
                });
                await prepared.context.persistSessionEntry();
                basePersisted = true;
                await prepared.context.runContinuationSession?.sync();
              })();
              await usageSettlement;
              return usage;
            };
            let terminalOutcome: AgentRunTerminalOutcome | undefined;
            const lifecycle = createAgentLifecycleTerminalBackstop({
              runId,
              sessionKey: prepared.context.runSessionKey,
              startedAt: turnStartedAtMs,
              getLifecycleGeneration: () => runLifecycleGeneration,
              resolveTerminationFields: (error) =>
                resolveAgentRunErrorLifecycleFields(error, abortSignal),
            });
            try {
              const deferral = await awaitStartPolicy();
              if (deferral) {
                return deferredResult(deferral);
              }
              assertAgentRunLifecycleGenerationCurrent(runLifecycleGeneration);
              runContextOwnerToken = claimAgentRunContext(
                runId,
                {
                  sessionKey: prepared.context.runSessionKey,
                  sessionId: initialSessionId,
                  agentId: prepared.context.agentId,
                  lifecycleGeneration: runLifecycleGeneration,
                  cronRunsByJobId: new Map([
                    [
                      params.job.id,
                      {
                        nextCheckEnabled:
                          params.job.pacing !== undefined ||
                          isCronOneShotContinuationJob(params.job),
                        assertCurrent: assertInvocationCurrent,
                      },
                    ],
                  ]),
                },
                {
                  trackOwner: true,
                  ownsContext: true,
                },
              );
              const { executeCronRun } = await cronExecutorRuntimeLoader.load();
              const executeAdmittedCronRun = () =>
                executeCronRun({
                  ...prepared.context,
                  occurrence: params.occurrence,
                  runId,
                  cfg: params.cfg,
                  job: params.job,
                  trigger: params.trigger,
                  deliveryAttemptFence: params.deliveryAttemptFence,
                  lane: params.lane,
                  agentVerboseDefault: prepared.context.agentCfg?.verboseDefault,
                  persistRunContinuationSession: prepared.context.runContinuationSession?.sync,
                  recordScheduledMemoryParent:
                    prepared.context.runContinuationSession?.recordScheduledMemoryParent,
                  abortSignal,
                  lifecycle: {
                    ...lifecycle,
                    note: (evt) => {
                      tokenBudget?.noteAgentEvent(evt);
                      lifecycle.note(evt);
                    },
                    capture: (phase, resultOrError, extraData) =>
                      lifecycle.capture(phase, resultOrError, {
                        ...extraData,
                        ...resolveExecutionStartedMetadata(),
                      }),
                  },
                  onPromptAdmission: (admission) => {
                    promptAdmission?.close();
                    promptAdmission = admission;
                  },
                  onExecutionStarted: notifyExecutionStarted,
                  onExecutionPhase: notifyExecutionPhase,
                  onLaneWait: params.onLaneWait,
                  beforeCandidate: () => tokenBudget?.noteCandidateStarted(),
                  onFailedCandidateUsage: (failedUsage) =>
                    tokenBudget?.noteFailedCandidate(failedUsage),
                  onPromptFailure: (denial) => {
                    latestPromptDenial = denial;
                  },
                  onPromptCompleted: (runs) => {
                    latestPromptDenial = runs.at(-1)?.carriedExecDenial;
                    completedPromptRuns = runs;
                    tokenBudget?.notePromptsCompleted(runs);
                    if (
                      !hadPotentialSideEffects &&
                      runs.at(-1)?.runResult.meta?.hadPotentialSideEffects
                    ) {
                      hadPotentialSideEffects = true;
                      params.onPotentialSideEffects?.();
                    }
                  },
                  abortReason,
                  isAborted,
                  thinking: {
                    pinnedLevel: prepared.context.thinkingSelection.immutableThinkLevel,
                    catalog: prepared.context.thinkingSelection.catalog,
                    loadCatalog: prepared.context.thinkingSelection.loadThinkingCatalog,
                  },
                  executionIdentity: params.executionIdentity,
                  admissionSource: params.admissionSource,
                });
              const execution = await prepared.context.sessionPreparationEffect.run(() =>
                withAgentRunLifecycleGeneration(runLifecycleGeneration, executeAdmittedCronRun),
              );
              if (ownReplyOperation) {
                finishReplyOperationBackend(ownReplyOperation);
              }
              terminalOutcome = resolveCronAgentTerminalOutcome({
                phase: "end",
                data: execution.runResult.meta,
                operation: ownReplyOperation,
                signal: abortSignal,
              });
              lifecycle.emit("end", execution.runResult, resolveExecutionStartedMetadata());
              finalModelResponse = resolveDiagnosticModelContentCapturePolicy(params.cfg)
                .outputMessages
                ? resolveDiagnosticModelResponse(execution.runResult)
                : undefined;
              await promptAdmission?.finish();
              const automationRun = getAgentRunContext(runId)?.cronRunsByJobId?.get(params.job.id);
              const automationResult = automationRun?.result;
              if (automationRun) {
                automationRun.closed = true;
              }
              const finalized = await finalizeCronRun({
                runId,
                automationResult,
                prepared: prepared.context,
                execution,
                recoveryClassification: resolveRecoveryClassification(),
                recoveryError: resolveRecoveryClassification(true),
                abortReason,
                isAborted,
                settleUsage,
                markCronRunSessionCleanupHandled: () => {
                  cronRunSessionCleanupHandled = true;
                },
                beforeSessionDelete: prepared.context.sessionPreparationEffect.release,
              });
              if (finalized.status === "error") {
                outcome = "error";
                outcomeError = finalized.error;
                finalized.hadPotentialSideEffects = hadPotentialSideEffects;
                const runError = execution.runResult.meta?.error;
                finalized.errorClassification = classifyLearningThroughput(
                  params.job,
                  resolveCronAgentErrorClassification(terminalOutcome, runError?.reason),
                  {
                    payloads: execution.runResult.payloads,
                    error: runError,
                    attempts: execution.fallbackAttempts,
                  },
                );
                finalized.interruptedByRestart =
                  resolveAgentRunErrorLifecycleFields(undefined, abortSignal).stopReason ===
                  "restart";
                const budgetReached = tokenBudgetReached();
                if (budgetReached) {
                  finalized.errorClassification = budgetReached.errorClassification;
                  finalized.failureNotificationDetail = budgetReached.failureNotificationDetail;
                  finalized.agentTerminal = undefined;
                } else if (
                  finalized.interruptedByRestart ||
                  lifecycleAbortController.signal.aborted
                ) {
                  finalized.errorClassification = { kind: "aborted" };
                  finalized.agentTerminal = undefined;
                } else if (
                  finalized.errorClassification?.kind === "reason" &&
                  finalized.errorClassification.reason === "rate_limit" &&
                  typeof runError?.rateLimitResetAt === "number" &&
                  Number.isFinite(runError.rateLimitResetAt)
                ) {
                  finalized.rateLimitResetAt = runError.rateLimitResetAt;
                }
              }
              if (finalized.result && automationRun?.checks) {
                finalized.checks = automationRun.checks;
              }
              const delayMs = consumeCronNextCheckProposal(runId, params.job.id);
              if (finalized.status === "ok" && params.onRunCompleted) {
                const { operatorAuthority } = prepared.context;
                try {
                  params.onRunCompleted({
                    job: params.job,
                    cfg: prepared.context.cfgWithAgentDefaults,
                    agentId: prepared.context.agentId,
                    agentSessionKey: prepared.context.agentSessionKey,
                    runSessionKey: prepared.context.runSessionKey,
                    operatorAuthority,
                    release: operatorAuthority?.retain?.() ?? (() => {}),
                  });
                } catch (error) {
                  logWarn(`[cron:${params.job.id}] automation review skipped: ${String(error)}`);
                }
              }
              return finalized.status !== "ok" || delayMs === undefined
                ? finalized
                : { ...finalized, nextCheck: { delayMs } };
            } catch (cause) {
              // A local turn can use its resolved chat channel. If routing failed,
              // renewing the same creator grant cannot select a destination.
              const { deliveryPlan, resolvedDelivery } = prepared.context;
              const routeFailure =
                !executionStarted &&
                cause instanceof MissingCronCreatorChannelError &&
                !resolvedDelivery.ok &&
                !resolvedDelivery.channel &&
                shouldResolveCronChatTarget(deliveryPlan) &&
                normalizeCronScheduledToolCallerOrigin(
                  params.job.toolsAllowProvenance?.callerOrigin,
                ).kind === "local"
                  ? resolvedDelivery.error
                  : undefined;
              const err = routeFailure ?? cause;
              terminalOutcome ??= resolveCronAgentTerminalOutcome({
                phase: "error",
                error: err,
                data: isCommandLaneTaskTimeoutError(err) ? { stopReason: "timeout" } : undefined,
                operation: ownReplyOperation,
                signal: abortSignal,
              });
              lifecycle.emit("error", err, resolveExecutionStartedMetadata());
              interruptedByRestart =
                resolveAgentRunErrorLifecycleFields(err, abortSignal).stopReason === "restart";
              await promptAdmission?.finish();
              consumeCronNextCheckProposal(runId, params.job.id);
              if (admissionDeferredReason && !executionStarted) {
                return deferredResult(admissionDeferredReason);
              }
              const isCronLaneTimeout =
                isAborted() || isCommandLaneTaskTimeoutError(err, CommandLane.CronNested);
              const recoveryClassification = resolveRecoveryClassification();
              const channelRefusal =
                !executionStarted &&
                !isCronLaneTimeout &&
                !interruptedByRestart &&
                !lifecycleAbortController.signal.aborted
                  ? cronCreatorChannelRefusal(err, params.job)
                  : undefined;
              const missingCreatorChannel = channelRefusal?.errorClassification;
              const budgetReached = interruptedByRestart ? undefined : tokenBudgetReached();
              const error = budgetReached
                ? budgetReached.message
                : recoveryClassification?.trim() && !interruptedByRestart
                  ? resolveRecoveryClassification(true)
                  : isCronLaneTimeout
                    ? abortReason()
                    : (channelRefusal?.error ?? normalizeCronRunErrorText(err));
              const failover = findErrorProperty(err, (candidate) =>
                isFailoverError(candidate) ? candidate : undefined,
              );
              outcome = "error";
              outcomeError = error;
              const admissionDisposition =
                err instanceof CronSessionLifecycleClaimError
                  ? err.admissionDisposition
                  : !executionStarted
                    ? "rejected"
                    : undefined;
              if (completedPromptRuns.length > 0) {
                try {
                  await settleUsage();
                } catch (usageError) {
                  if (usageError !== err) {
                    logWarn(
                      `[cron:${params.job.id}] Failed to settle completed prompt usage: ${String(usageError)}`,
                    );
                  }
                }
              }
              const errorClassification: CronRunErrorClassification | undefined = budgetReached
                ? budgetReached.errorClassification
                : err instanceof CronOperatorSourceError
                  ? { kind: "permanent" }
                  : err instanceof CronSessionLifecycleClaimError
                    ? { kind: "session-conflict" }
                    : interruptedByRestart || lifecycleAbortController.signal.aborted
                      ? { kind: "aborted" }
                      : resolveCronAgentErrorClassification(
                          terminalOutcome,
                          failover?.reason,
                          missingCreatorChannel,
                        );
              const terminalAuthRecovery =
                errorClassification?.kind === "reason" &&
                (errorClassification.reason === "auth" ||
                  errorClassification.reason === "auth_permanent")
                  ? resolveCronAuthRecovery(
                      !isCronLaneTimeout &&
                        !recoveryClassification?.trim() &&
                        terminalOutcome.stopReason !== "auth-revoked"
                        ? failover
                        : undefined,
                    )
                  : undefined;
              return prepared.context.withRunSession({
                status: "error",
                error,
                ...(missingCreatorChannel || routeFailure
                  ? { delivered: false, deliveryAttempted: false }
                  : {}),
                failureNotificationDetail: budgetReached
                  ? budgetReached.failureNotificationDetail
                  : interruptedByRestart
                    ? undefined
                    : (missingCreatorChannel ??
                      resolveCronRecoveryFailureDetail(recoveryClassification)),
                agentTerminal:
                  !isCronLaneTimeout &&
                  !interruptedByRestart &&
                  executionStarted &&
                  !admissionDisposition
                    ? readAgentTerminalSnapshot(err)
                    : undefined,
                interruptedByRestart,
                rateLimitResetAt: resolveCronRateLimitResetAt(err),
                errorClassification: classifyLearningThroughput(params.job, errorClassification, {
                  failover,
                }),
                ...(terminalAuthRecovery ? { terminalAuthRecovery } : {}),
                executionStarted,
                usage,
                hadPotentialSideEffects,
                ...(admissionDisposition ? { admissionDisposition } : {}),
                provider: prepared.context.liveSelection.provider,
                model: prepared.context.liveSelection.model,
                diagnostics: mergeCronRunDiagnostics(
                  prepared.context.preflightDiagnostics,
                  latestPromptDenial
                    ? createCronRunDiagnosticsFromError("tool", latestPromptDenial.message)
                    : undefined,
                  createCronRunDiagnosticsFromError(
                    isCronLaneTimeout ? "cron-setup" : "agent-run",
                    isCronLaneTimeout || (failover && !recoveryClassification) ? error : err,
                  ),
                ),
              });
            } finally {
              await promptAdmission?.finish();
              const retainForRestart =
                params.trigger === "cron" &&
                !params.manualRun &&
                (interruptedByRestart ||
                  resolveAgentRunErrorLifecycleFields(undefined, abortSignal).stopReason ===
                    "restart") &&
                !params.job.state?.restartRetryConsumed;
              try {
                await prepared.context.runContinuationSession?.seal({
                  basePersisted: basePersisted && !retainForRestart,
                });
              } catch (sealError) {
                logWarn(
                  `[cron:${params.job.id}] Failed to seal run continuation during cleanup: ${String(sealError)}`,
                );
              }
              const finalSessionRef = {
                sessionId: prepared.context.currentRunSessionId(),
                sessionKey: prepared.context.runSessionKey,
              };
              try {
                if (diagnosticsEnabled) {
                  logMessageDispatchCompleted({
                    ...finalSessionRef,
                    channel: "cron",
                    source: "cron-isolated",
                    durationMs: Date.now() - turnStartedAtMs,
                    outcome,
                    error: outcomeError,
                  });
                }
                messageLifecycle.markIdle(undefined, finalSessionRef);
                messageLifecycle.markProcessed(outcome, {
                  ...finalSessionRef,
                  error: outcomeError,
                  userPrompt: prepared.context.commandBody || undefined,
                  finalResponse: finalModelResponse,
                });
              } finally {
                try {
                  if (!cronRunSessionCleanupHandled && !retainForRestart) {
                    await cleanupCronRunSessionAfterRun({
                      job: params.job,
                      agentSessionKey: prepared.context.agentSessionKey,
                      sessionId: prepared.context.currentRunSessionId(),
                      lifecycleRevision: prepared.context.cronSession.lifecycleRevision,
                      sessionUpdatedAt: prepared.context.cronSession.sessionEntry.updatedAt,
                      beforeDelete: prepared.context.sessionPreparationEffect.release,
                      reason: "cron-delete-after-run-finally",
                    });
                  }
                } finally {
                  try {
                    try {
                      await disposeCronRunContext({
                        runId,
                        sessionId: initialSessionId,
                        cronSession: prepared.context.cronSession,
                        ownsSessionRuntime,
                        runContextOwnerToken,
                      });
                    } finally {
                      prepared.context.sessionPreparationEffect.release();
                    }
                  } finally {
                    if (prepared.context.runSessionKey !== prepared.context.agentSessionKey) {
                      await cleanupBrowserSessionsForLifecycleEnd({
                        cfg: prepared.context.cfgWithAgentDefaults,
                        sessionKeys: [prepared.context.runSessionKey],
                        onWarn: (message) => logWarn(`[cron:${params.job.id}] ${message}`),
                      });
                    }
                  }
                }
              }
            }
          }),
        snapshotBorrow.read,
      );
    } finally {
      snapshotBorrow.close();
    }
  }
}
