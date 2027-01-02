import { racePromiseWithAbortSignal } from "@openclaw/retry";
import { formatErrorMessageForDisplay } from "../../infra/error-diagnostics.js";
import { buildTimeoutAbortSignal } from "../../utils/fetch-timeout.js";
import {
  isCliSessionInvalidatingFailoverReason,
  resolveCliSessionAuthMismatch,
} from "../cli-session.js";
import type { EmbeddedAgentRunResult } from "../embedded-agent-runner.js";
import { type FailoverError, isFailoverError } from "../failover-error.js";
import { runCliCleanup } from "./cleanup.js";
import { isCliReusedProcessAuthFailure } from "./exit-error.js";
import { CLI_FORK_HISTORY_REFUSAL } from "./history-boundary.js";
import { cliBackendLog } from "./log.js";
import {
  loadCliSessionPromptContext,
  prepareCliSessionHistoryInput,
  resolveAutoCliSessionReseedHistoryChars,
} from "./session-history.js";
import type { CliReusableSession, PreparedCliRunContext } from "./types.js";

export type CliRecoveryOptions = {
  timeoutMs?: number;
  forkCliSessionOnResume?: boolean;
  resumeAt?: string;
  onForkSuccessorPersisted?: (sessionId: string) => void;
};

export function resolveCliSessionId(reusableCliSession: CliReusableSession): string | undefined {
  return reusableCliSession.mode === "reuse" || reusableCliSession.mode === "reuse-with-drift"
    ? reusableCliSession.sessionId
    : undefined;
}

const FRESH_SESSION_RECOVERY_CODES: Partial<Record<FailoverError["reason"], string>> = {
  unknown: "cli_unknown_empty_failure",
  empty_response: "cli_unknown_empty_failure",
  format: "cli_synthetic_no_response",
  timeout: "cli_no_output_timeout",
  context_overflow: "cli_context_overflow",
};

function shouldRetryFreshCliSessionAfterFailover(params: {
  error: FailoverError;
  hasHistoryPrompt: boolean;
  recoveryPolicy?: "replace-binding" | "invalidated-only";
}): boolean {
  if (!params.hasHistoryPrompt) {
    return false;
  }
  if (
    params.recoveryPolicy === "invalidated-only" &&
    !isCliSessionInvalidatingFailoverReason(params.error.reason)
  ) {
    return false;
  }
  const code = FRESH_SESSION_RECOVERY_CODES[params.error.reason];
  return (
    params.error.reason === "session_expired" || (code !== undefined && params.error.code === code)
  );
}

function remainingCliRecoveryBudgetMs(timeoutMs: number, startedMonotonicMs: number): number {
  return Math.floor(timeoutMs - (performance.now() - startedMonotonicMs));
}

export async function runCliRecovery<TAttempt>(params: {
  context: PreparedCliRunContext;
  executeAttempt: (cliSessionIdToUse?: string, options?: CliRecoveryOptions) => Promise<TAttempt>;
  finishAttempt: (
    attempt: TAttempt,
    fallbackCliSessionId?: string,
  ) => Promise<EmbeddedAgentRunResult>;
  finishDeliveredFailure?: (
    error: unknown,
    bindingReplacedDuringRun: boolean,
  ) => Promise<EmbeddedAgentRunResult | undefined>;
  onTerminalFailure?: (error: unknown) => Promise<void>;
}): Promise<EmbeddedAgentRunResult> {
  const { context } = params;
  const runParams = context.params;
  const reusableCliSessionId = resolveCliSessionId(context.reusableCliSession);
  const resumeCheckpointId = runParams.cliSessionBinding?.resumeCheckpointId;
  let retryableSessionId = reusableCliSessionId;
  const onForkSuccessorPersisted = (sessionId: string) => {
    retryableSessionId = sessionId;
  };
  const logFailure = (kind: "terminal" | "delivered", error: unknown) =>
    cliBackendLog.warn(
      `cli ${kind} failure: provider=${runParams.provider} model=${context.modelId} durationMs=${Date.now() - context.started} runId=${runParams.runId} error=${formatErrorMessageForDisplay(error)}`,
    );
  const failTerminal = async (error: unknown): Promise<never> => {
    logFailure("terminal", error);
    await params.onTerminalFailure?.(error);
    throw error;
  };
  const finishDeliveredFailure = async (error: unknown) => {
    const result = await params.finishDeliveredFailure?.(
      error,
      retryableSessionId !== reusableCliSessionId,
    );
    if (result) {
      logFailure("delivered", error);
    }
    return result;
  };
  try {
    return await params.finishAttempt(
      await params.executeAttempt(
        reusableCliSessionId,
        runParams.forkCliSessionOnResume ? { onForkSuccessorPersisted } : undefined,
      ),
      reusableCliSessionId,
    );
  } catch (err) {
    const deliveredFailure = await finishDeliveredFailure(err);
    if (deliveredFailure) {
      return deliveredFailure;
    }
    runParams.assertCurrent?.();
    const restoreFork =
      runParams.controlOperation === "fork" &&
      runParams.sessionManager &&
      isFailoverError(err) &&
      isCliSessionInvalidatingFailoverReason(err.reason);
    const prepareForkHistory = async (signal?: AbortSignal) => {
      const history = context.freshForkRetry
        ? await context.freshForkRetry.recover(signal)
        : await loadCliSessionPromptContext({
            sessionManager: runParams.sessionManager,
            claudeForkHistory: context.claudeForkHistory,
            abortSignal: signal,
            recoverForkImages: context.executionTarget.kind === "plugin",
            rawTranscriptReseedReason: resolveCliSessionAuthMismatch({
              binding: runParams.cliSessionBinding,
              authProfileId: context.effectiveAuthProfileId,
              authEpoch: context.authEpoch,
              authEpochVersion: context.authEpochVersion,
            }),
          });
      const historyInput = await prepareCliSessionHistoryInput({
        messages: history.reseedMessages,
        preferRecentImageTurns: context.backendResolved.id === "google-gemini-cli",
        prompt: context.freshForkRetry?.prompt ?? runParams.prompt,
        workspaceDir: context.workspaceDir,
        config: runParams.config,
        abortSignal: signal,
        escapeFileReferences:
          Boolean(context.freshForkRetry) && context.preparedBackend.backend.imageArg === "@",
        maxHistoryChars:
          context.freshForkRetry?.maxHistoryChars ??
          resolveAutoCliSessionReseedHistoryChars(context.contextWindowInfo?.tokens ?? 0),
      });
      if (!historyInput) {
        throw err;
      }
      if (context.freshForkRetry) {
        context.contextHandoff = history.contextHandoff;
      }
      Object.assign(context, historyInput);
    };
    let recoveryError = err;
    let forkAttempted = false;
    for (const forkResume of [true, false]) {
      if (!isFailoverError(recoveryError) || !retryableSessionId || !runParams.sessionKey) {
        break;
      }
      const resumeRefused =
        !forkResume && !forkAttempted && isCliReusedProcessAuthFailure(recoveryError);
      const prepareRetry = forkResume
        ? runParams.onBeforeForkedCliSessionRetry
        : resumeRefused
          ? undefined
          : runParams.onBeforeFreshCliSessionRetry;
      const eligible = forkResume
        ? !runParams.forkCliSessionOnResume &&
          ((recoveryError.reason === "timeout" && recoveryError.code === "cli_no_output_timeout") ||
            isCliReusedProcessAuthFailure(recoveryError)) &&
          resumeCheckpointId &&
          context.preparedBackend.backend.forkArg &&
          context.preparedBackend.backend.resumeAtArg &&
          prepareRetry
        : resumeRefused ||
          shouldRetryFreshCliSessionAfterFailover({
            error: recoveryError,
            hasHistoryPrompt: Boolean(context.openClawHistoryPrompt || restoreFork),
            recoveryPolicy: context.preparedBackend.backend.freshSessionRecovery,
          });
      if (!eligible) {
        continue;
      }
      forkAttempted ||= forkResume;
      try {
        const remainingBudget = () => {
          const remaining = remainingCliRecoveryBudgetMs(
            runParams.timeoutMs,
            context.startedMonotonicMs,
          );
          if (remaining <= 0) {
            throw recoveryError;
          }
          return remaining;
        };
        let retryTimeoutMs = remainingBudget();
        if (!forkResume && (restoreFork || (context.freshForkRetry && !resumeRefused))) {
          if (runParams.cliForkHistorySource && !context.cliHistoryAdmission?.replaysHistory) {
            throw new Error(CLI_FORK_HISTORY_REFUSAL, { cause: err });
          }
          const deadline = buildTimeoutAbortSignal({
            timeoutMs: retryTimeoutMs,
            signal: runParams.abortSignal,
            logTimeout: false,
          });
          await racePromiseWithAbortSignal(
            () => prepareForkHistory(deadline.signal),
            deadline.signal,
            () => runParams.abortSignal?.reason ?? recoveryError,
          ).finally(deadline.cleanup);
          retryTimeoutMs = remainingBudget();
        }
        if (
          prepareRetry &&
          !(await prepareRetry.call(runParams, {
            provider: runParams.provider,
            reason: recoveryError.reason,
            sessionId: retryableSessionId,
          }))
        ) {
          throw recoveryError;
        }
        if (context.preparedBackend.closeLiveSession && context.prepareRecoveryProcess) {
          const { closeLiveSession } = context.preparedBackend;
          const close = () => closeLiveSession("restart");
          await runCliCleanup(
            runParams,
            "cli-recovery-process-close",
            () =>
              context.pluginExecutionConsumer
                ? context.pluginExecutionConsumer.run(close)
                : close(),
            "required",
          );
          remainingBudget();
          const replacement = await context.prepareRecoveryProcess();
          context.preparedBackend = replacement.preparedBackend;
          context.claudeSkillsPlugin = replacement.claudeSkillsPlugin;
          retryTimeoutMs = remainingBudget();
        }
        cliBackendLog.warn(
          `cli session recovery ${forkResume ? "fork" : "retry"}: provider=${runParams.provider} reason=${recoveryError.reason} sessionKey=${runParams.sessionKey}`,
        );
        return await params.finishAttempt(
          await params.executeAttempt(
            forkResume || resumeRefused ? retryableSessionId : undefined,
            {
              timeoutMs: retryTimeoutMs,
              forkCliSessionOnResume: forkResume,
              ...(forkResume ? { resumeAt: resumeCheckpointId, onForkSuccessorPersisted } : {}),
            },
          ),
          resumeRefused ? retryableSessionId : undefined,
        );
      } catch (retryError) {
        const deliveredRetryFailure = await finishDeliveredFailure(retryError);
        if (deliveredRetryFailure) {
          return deliveredRetryFailure;
        }
        if (!forkResume) {
          return await failTerminal(retryError);
        }
        runParams.assertCurrent?.();
        recoveryError =
          isFailoverError(retryError) && retryError.code === "cli_resume_at_unsupported"
            ? err
            : retryError;
      }
    }
    return await failTerminal(recoveryError);
  }
}
