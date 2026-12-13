import { randomUUID } from "node:crypto";
import { retireSessionMcpRuntime } from "../../agents/agent-bundle-mcp-tools.js";
import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import { readAgentTerminalSnapshot } from "../../agents/agent-terminal-snapshot.js";
import { resolveDiagnosticModelResponse } from "../../agents/diagnostic-model-response.js";
import { findErrorProperty, isFailoverError } from "../../agents/failover/error.js";
import { withPreparedModelRuntimePluginGenerationScope } from "../../agents/prepared-model-runtime-generation-scope.js";
import {
  createAgentRunDirectAbortError,
  isAgentRunRestartAbortReason,
  resolveAgentRunErrorLifecycleFields,
} from "../../agents/run-termination.js";
import { createAgentLifecycleTerminalBackstop } from "../../auto-reply/reply/agent-lifecycle-terminal.js";
import { cleanupBrowserSessionsForLifecycleEnd } from "../../browser-lifecycle-cleanup.js";
import { selectLiveRuntimeConfig } from "../../config/runtime-snapshot.js";
import type { restoreCronOperatorSource } from "../../gateway/cron-operator-source.js";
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
import { isDiagnosticsEnabled } from "../../infra/diagnostic-events.js";
import { resolveDiagnosticModelContentCapturePolicy } from "../../infra/diagnostic-llm-content.js";
import {
  createDiagnosticTraceContextFromActiveScope,
  runWithDiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import { isFastTestRuntimeEnv } from "../../infra/env.js";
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
import { resolveCronConfigurationRefusal } from "../configuration-refusal.js";
import { isCronExecutionIdle } from "../execution-idle.js";
import { resolveCronOwnerTransferRecoveryError } from "../human-owner.js";
import { CronOperatorSourceError } from "../operator-source-error.js";
import { resolveCronRateLimitResetAt } from "../rate-limit-reset.js";
import { CronSessionLifecycleClaimError } from "../run-authority.js";
import { createCronRunDiagnosticsFromError, mergeCronRunDiagnostics } from "../run-diagnostics.js";
import {
  resolveCronAgentErrorClassification,
  resolveCronAgentTerminalOutcome,
} from "../run-error-reason.js";
import {
  normalizeCronRunErrorText,
  resolveCronAbortReasonText,
} from "../service/execution-errors.js";
import { isCronOneShotContinuationJob } from "../service/one-shot-schedule.js";
import type { CronAgentExecutionPhaseUpdate } from "../types.js";
import type { CronRunExecutionParams } from "./run-execution.types.js";
import {
  finalizeCronRun,
  resolveCronRecoveryClassification,
  resolveCronRecoveryFailureDetail,
} from "./run-finalize.js";
import type { RunCronAgentTurnParams } from "./run-prepare-runtime.js";
import { prepareCronRunContext, type PreparedCronRunContext } from "./run-prepare.js";
import type { MutableCronSession } from "./run-session-state.js";
import { applyCronRunUsage, recordCronRunUsage } from "./run-usage.js";
import { logWarn } from "./run.runtime.js";
import type { CronCompletedPromptRun, RunCronAgentTurnResult } from "./run.types.js";
import { cleanupCronRunSessionAfterRun } from "./session-cleanup.js";

const cronExecutorRuntimeLoader = createLazyImportLoader(() => import("./run-executor.runtime.js"));
const cronOperatorSourceLoader = createLazyImportLoader(
  () => import("../../gateway/cron-operator-source.js"),
);

// Release the full session snapshot after persistence and delivery to avoid retaining skill prompts.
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

/** Runs one isolated cron agent turn, including setup, execution, delivery, and persistence. */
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
  const isAborted = () => abortSignal?.aborted ?? false;
  const abortReason = () =>
    resolveCronAbortReasonText(abortSignal?.reason) ?? "cron: job execution timed out";
  const isFastTestEnv = isFastTestRuntimeEnv();
  let preparation: Awaited<ReturnType<typeof prepareCronRunContext>>;
  try {
    preparation = await prepareCronRunContext({
      input: { ...params, abortSignal },
      isFastTestEnv,
      // The session controller names the cause (operator Stop, delete, reset, restart), as it
      // does for its own effects; restart drains always pass the restart error.
      onLifecycleInterrupt: (reason) =>
        lifecycleAbortController.abort(
          reason instanceof Error ? reason : createAgentRunDirectAbortError(),
        ),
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
    if (err instanceof CronSessionLifecycleClaimError) {
      return {
        status: "error",
        error: err.message,
        errorClassification: { kind: "session-conflict" },
        executionStarted: false,
        admissionDisposition: err.admissionDisposition,
      };
    }
    // Stopped while queued or preparing: a cancellation. A restart keeps its own recovery.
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
    using operatorLease = new DisposableStack();
    await using _ = {
      [Symbol.asyncDispose]: async () => {
        await prepared.context.workspaceLease?.release();
      },
    };
    let leaseActive = true;
    // Accounting, delivery, and teardown use the same metadata as inference. Keep
    // the lease open until cleanup finishes, then fence detached borrowed work.
    try {
      const runTurn: typeof withPreparedModelRuntimePluginGenerationScope = (
        generation,
        run,
        borrow,
      ) =>
        preparedRuntimeLease.run(() =>
          withPreparedModelRuntimePluginGenerationScope(generation, run, borrow),
        );
      return await runTurn(
        preparedRuntimeLease.pluginGeneration,
        () =>
          withPluginRuntimeGenerationScope(preparedRuntimeLease.snapshot, async () => {
            // One invocation owns retries and fallbacks; persistent transcripts outlive that identity.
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
            const resolveUnstartedTerminalMetadata = () =>
              executionStarted ? undefined : { executionStarted: false, providerStarted: false };
            let admissionDeferredReason: "busy" | "active-hours" | undefined;
            const ownReplyOperation = getCurrentSessionControllerOwner();
            const resolveRecoveryClassification = () =>
              resolveCronRecoveryClassification(ownReplyOperation);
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
              // A fallback is already part of a started occurrence and cannot be deferred for replay.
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
            let finalModelResponse: string | undefined;
            let cronRunSessionCleanupHandled = false;
            let completedPromptRuns: readonly CronCompletedPromptRun[] = [];
            let promptAdmission:
              | Parameters<CronRunExecutionParams["onPromptAdmission"]>[0]
              | undefined;
            let usage: RunCronAgentTurnResult["usage"];
            let usageSettlement: Promise<void> | undefined;
            const settleUsage = async (contextTokens?: number) => {
              usageSettlement ??= (async () => {
                usage = applyCronRunUsage(prepared.context, completedPromptRuns);
                await recordCronRunUsage({
                  prepared: prepared.context,
                  runs: completedPromptRuns,
                  contextTokens,
                });
                await prepared.context.persistSessionEntry();
                await prepared.context.runContinuationSession?.seal({ basePersisted: true });
              })();
              await usageSettlement;
              return usage;
            };
            // The execution owner spans model fallback retries. Individual
            // attempts must not retire the shared run before that execution settles.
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
              let operator: Awaited<ReturnType<typeof restoreCronOperatorSource>>;
              try {
                operator = params.job.operatorSource
                  ? await (
                      await cronOperatorSourceLoader.load()
                    ).restoreCronOperatorSource({
                      job: params.job,
                      target: {
                        agentId: prepared.context.agentId,
                        sessionKey: prepared.context.runSessionKey,
                      },
                      signal: abortSignal,
                      deliveryAttemptFence: params.deliveryAttemptFence,
                    })
                  : undefined;
              } catch (error) {
                if (!(error instanceof GatewayDispatchUnavailableError) || !error.retryable) {
                  throw error;
                }
                // Source recovery precedes model/tool admission. Keep its typed
                // transient disposition so a one-shot retries the same intent.
                return {
                  status: "error",
                  error: normalizeCronRunErrorText(error),
                  executionStarted: false,
                  errorClassification: { kind: "reason", reason: "server_error" },
                };
              }
              if (operator) {
                operatorLease.defer(operator.release);
              }
              const executionParams: Parameters<typeof executeCronRun>[0] = {
                ...prepared.context,
                operatorAuthority: operator?.authority,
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
                  capture: (phase, resultOrError, extraData) =>
                    lifecycle.capture(phase, resultOrError, {
                      ...extraData,
                      ...resolveUnstartedTerminalMetadata(),
                    }),
                },
                onPromptAdmission: (admission) => {
                  promptAdmission?.close();
                  promptAdmission = admission;
                },
                onExecutionStarted: notifyExecutionStarted,
                onExecutionPhase: notifyExecutionPhase,
                onLaneWait: params.onLaneWait,
                onPromptCompleted: (runs) => {
                  completedPromptRuns = runs;
                },
                abortReason,
                isAborted,
                immutableThinkLevel: prepared.context.thinkingSelection.immutableThinkLevel,
                thinkingCatalog: prepared.context.thinkingSelection.catalog,
                loadThinkingCatalog: prepared.context.thinkingSelection.loadThinkingCatalog,
                executionIdentity: params.executionIdentity,
                admissionSource: params.admissionSource,
              };
              const execution = await prepared.context.sessionPreparationEffect.run(() =>
                withAgentRunLifecycleGeneration(runLifecycleGeneration, () =>
                  executeCronRun(executionParams),
                ),
              );
              if (ownReplyOperation) {
                // No retry can start another backend now. Finalization may await child results.
                finishReplyOperationBackend(ownReplyOperation);
              }
              // Publish the execution fact captured before bookkeeping; cron persistence
              // and delivery retain their separate workflow outcome.
              terminalOutcome = resolveCronAgentTerminalOutcome({
                phase: "end",
                data: execution.runResult.meta,
                operation: ownReplyOperation,
                signal: abortSignal,
              });
              lifecycle.emit("end", execution.runResult, resolveUnstartedTerminalMetadata());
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
                abortReason,
                isAborted,
                settleUsage,
                markCronRunSessionCleanupHandled: () => {
                  cronRunSessionCleanupHandled = true;
                },
                // Self-deleting sessions must release before their own lifecycle mutation.
                // Other runs retain admission through delivery and release in finally.
                beforeSessionDelete: prepared.context.sessionPreparationEffect.release,
              });
              if (finalized.status === "error") {
                outcome = "error";
                outcomeError = finalized.error;
                const runError = execution.runResult.meta?.error;
                finalized.errorClassification = resolveCronAgentErrorClassification(
                  terminalOutcome,
                  runError?.reason,
                );
                finalized.interruptedByRestart =
                  resolveAgentRunErrorLifecycleFields(undefined, abortSignal).stopReason ===
                  "restart";
                // A session-controller interrupt (Stop, delete, reset, restart) is a
                // cancellation whatever terminal the runner reports; only restart retries.
                if (finalized.interruptedByRestart || lifecycleAbortController.signal.aborted) {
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
              const delayMs = consumeCronNextCheckProposal(runId, params.job.id);
              return finalized.status !== "ok" || delayMs === undefined
                ? finalized
                : { ...finalized, nextCheck: { delayMs } };
            } catch (err) {
              terminalOutcome ??= resolveCronAgentTerminalOutcome({
                phase: "error",
                error: err,
                data: isCommandLaneTaskTimeoutError(err) ? { stopReason: "timeout" } : undefined,
                operation: ownReplyOperation,
                signal: abortSignal,
              });
              lifecycle.emit("error", err, resolveUnstartedTerminalMetadata());
              const interruptedByRestart =
                resolveAgentRunErrorLifecycleFields(err, abortSignal).stopReason === "restart";
              await promptAdmission?.finish();
              consumeCronNextCheckProposal(runId, params.job.id);
              if (admissionDeferredReason && !executionStarted) {
                return deferredResult(admissionDeferredReason);
              }
              const isCronLaneTimeout =
                isAborted() || isCommandLaneTaskTimeoutError(err, CommandLane.CronNested);
              // A watchdog-cancelled run throws a generic abort. Surface the precise
              // recovery cause (e.g. blocked_tool_call) on the persisted error so the run
              // history (result.error -> job.state.lastError) and the chat/webhook alert
              // (params.error) record it instead of a cause-free literal. Restart
              // precedence is preserved, and a rate-limited stop keeps its own recovery
              // text instead of the mechanical watchdog reason.
              const recoveryClassification = resolveRecoveryClassification();
              const error =
                recoveryClassification &&
                recoveryClassification.trim().length > 0 &&
                !interruptedByRestart
                  ? recoveryClassification
                  : isCronLaneTimeout
                    ? abortReason()
                    : normalizeCronRunErrorText(err);
              // Preserve the provider's closed reason before user-facing text replaces the error object.
              const errorReason = findErrorProperty(err, (candidate) =>
                isFailoverError(candidate) ? candidate.reason : undefined,
              );
              const configurationRefusal = resolveCronConfigurationRefusal(
                isCronLaneTimeout ? undefined : err,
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
              return prepared.context.withRunSession({
                status: "error",
                error,
                // Project the controller-owned watchdog classification into this thrown
                // outcome so a watchdog-cancelled CLI run (which throws instead of
                // reaching finalizeCronRun) still records blocked_tool_call in the run
                // history and chat alert. Restart precedence is preserved: when the
                // failure was an interrupted restart, errorClassification already wins
                // and we omit the stall detail.
                failureNotificationDetail: interruptedByRestart
                  ? undefined
                  : (configurationRefusal?.failureNotificationDetail ??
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
                errorClassification:
                  err instanceof CronOperatorSourceError
                    ? { kind: "permanent" }
                    : err instanceof CronSessionLifecycleClaimError
                      ? { kind: "session-conflict" }
                      : interruptedByRestart || lifecycleAbortController.signal.aborted
                        ? { kind: "aborted" }
                        : resolveCronAgentErrorClassification(
                            terminalOutcome,
                            errorReason,
                            configurationRefusal?.errorClassification,
                          ),
                executionStarted,
                usage,
                ...(admissionDisposition ? { admissionDisposition } : {}),
                // Carry the already-resolved run model into the error/timeout row so
                // Task-run history keeps provider/model attribution instead of looking like
                // an un-attributed cron timeout. finalizeCronRun does the same via
                // telemetry on the aborted path; this catch never reaches it.
                provider: prepared.context.liveSelection.provider,
                model: prepared.context.liveSelection.model,
                diagnostics: mergeCronRunDiagnostics(
                  prepared.context.preflightDiagnostics,
                  createCronRunDiagnosticsFromError(
                    isCronLaneTimeout ? "cron-setup" : "agent-run",
                    isCronLaneTimeout ? error : err,
                  ),
                ),
              });
            } finally {
              // Terminal persistence must settle before the continuation rejects late events.
              await promptAdmission?.finish();
              try {
                await prepared.context.runContinuationSession?.seal();
              } catch (sealError) {
                logWarn(
                  `[cron:${params.job.id}] Failed to seal run continuation during cleanup: ${String(sealError)}`,
                );
              }
              // Final lifecycle events use the adopted run session when the agent persisted one.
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
                  if (!cronRunSessionCleanupHandled) {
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
                  // Release admission before exact-run alias deletion starts its own lifecycle mutation.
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
                    // Only run-scoped browser identities end here; persistent targets keep tracked tabs.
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
        () => (leaseActive ? preparedRuntimeLease.snapshot : undefined),
      );
    } finally {
      leaseActive = false;
    }
  }
}
