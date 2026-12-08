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
  buildCliSessionHistoryInput,
  loadCliSessionPromptContext,
  resolveAutoCliSessionReseedHistoryChars,
  loadCliForkImages,
} from "./session-history.js";
import type { CliReusableSession, PreparedCliRunContext } from "./types.js";

export type CliRecoveryOptions = {
  freshForkImageContext?: string;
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
  // Some CLIs can safely replace a resumable conversation after transport or
  // format failures. Backends that cannot must positively prove invalidation.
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

/**
 * Remaining retry budget measured against the run's monotonic anchor. Elapsed
 * monotonic time is fractional, so the result is floored to a whole millisecond:
 * this keeps the retry within the operator-configured budget and satisfies the
 * paired-node remote decoder's `Number.isInteger` timeout contract.
 */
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
    // Record only after every eligible recovery path is exhausted.
    logFailure("terminal", error);
    await params.onTerminalFailure?.(error);
    throw error;
  };
  // A failure after a message-tool send ends the run here instead of in failTerminal,
  // so it needs its own record of the cause.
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
      const { reseedMessages } = await loadCliSessionPromptContext({
        sessionManager: runParams.sessionManager,
        abortSignal: signal,
        recoverForkImages: context.executionTarget.kind === "plugin",
        rawTranscriptReseedReason: resolveCliSessionAuthMismatch({
          binding: runParams.cliSessionBinding,
          authProfileId: context.effectiveAuthProfileId,
          authEpoch: context.authEpoch,
          authEpochVersion: context.authEpochVersion,
        }),
      });
      const { prompt, images } = buildCliSessionHistoryInput({
        messages: reseedMessages,
        prompt: runParams.prompt,
        maxHistoryChars: resolveAutoCliSessionReseedHistoryChars(
          context.contextWindowInfo?.tokens ?? 0,
        ),
      });
      if (!prompt) {
        throw err;
      }
      context.openClawHistoryPrompt = prompt;
      if (images.some((image) => !image.hydrationSuppressed)) {
        context.forkImages = (
          await loadCliForkImages(
            { workspaceDir: context.workspaceDir, config: runParams.config },
            images,
            signal,
          )
        ).images;
        context.freshForkImageContext =
          "Screenshots refer to the numbered attachments in the recovered history.";
      }
    };
    let recoveryError = err;
    let forkAttempted = false;
    for (const forkResume of [true, false]) {
      if (!isFailoverError(recoveryError) || !retryableSessionId || !runParams.sessionKey) {
        break;
      }
      // A refused warm process that could not fork reruns in its own session, as a resend
      // would; the refused prompt then stays in the native transcript.
      const resumeRefused =
        !forkResume && !forkAttempted && isCliReusedProcessAuthFailure(recoveryError);
      const prepareRetry = forkResume
        ? runParams.onBeforeForkedCliSessionRetry
        : resumeRefused
          ? undefined
          : runParams.onBeforeFreshCliSessionRetry;
      const eligible = forkResume
        ? !runParams.forkCliSessionOnResume &&
          // A stalled turn, or a warm process refused for a credential it no longer holds,
          // reruns from the last answer in a fresh process without the failed attempt.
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
        if (restoreFork && !forkResume) {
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
        // Only a registered live process can have taken the bearer or claimed native skills.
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
              ...(!forkResume &&
              runParams.forkCliSessionOnResume &&
              recoveryError.reason === "session_expired"
                ? { freshForkImageContext: context.freshForkImageContext }
                : {}),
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
