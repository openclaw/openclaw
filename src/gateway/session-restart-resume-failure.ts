import { SUBAGENT_ENDED_REASON_ERROR } from "../agents/subagents/registry/subagent-lifecycle-events.js";
import { completeSubagentRunWithRecovery } from "../agents/subagents/registry/subagent-registry.js";
import type { SessionEventReceipt } from "../auto-reply/reply/session-event-contract.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { formatErrorMessageWithCode, readErrorName } from "../infra/errors.js";
import {
  sanitizeSessionRunError,
  truncateSessionRunError,
} from "../sessions/session-run-error-format.js";
import { recordGatewaySessionRunFailure } from "../sessions/session-run-error.js";
import { OperatorRefusalError, operatorRefusalText } from "./operator-refusal.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";

/** A recorded wait with no surviving source ends through its exact lifecycle owner. */
export async function recordUnreachableYieldFailure(params: {
  sessionKey: string;
  agentId: string;
  entry: InternalSessionEntry;
  signal: AbortSignal;
}): Promise<void> {
  const { entry, signal } = params;
  const runId = entry.lifecycleRunId;
  if (!runId) {
    return;
  }
  const error =
    "This turn yielded, but no registered continuation can resume it. The run has ended. Inspect its saved work, then send a message to continue.";
  await persistGatewaySessionLifecycleEvent({
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    expectedWriter: {
      sessionId: entry.sessionId,
      lifecycleRevision: entry.lifecycleRevision,
      runId,
      requireYielded: true,
    },
    assertCommitAllowed: () => signal.throwIfAborted(),
    event: {
      runId,
      sessionId: entry.sessionId,
      ts: Date.now(),
      data: { phase: "error", error, errorNotice: error },
    },
  });
  signal.throwIfAborted();
  await completeSubagentRunWithRecovery(
    {
      runId,
      endedAt: entry.endedAt,
      outcome: { status: "error", error },
      reason: SUBAGENT_ENDED_REASON_ERROR,
      settleYielded: true,
      // The exact session lifecycle above already owns the visible failure.
      suppressSessionEffects: true,
      triggerCleanup: true,
    },
    "yield-source-unavailable",
  );
}

/** Admission can fail before a reply owner exists to record its terminal outcome. */
export async function recordRestartResumeFailure(params: {
  target: { agentId: string; storePath: string; sessionKey: string; env?: NodeJS.ProcessEnv };
  entry: InternalSessionEntry;
  runId?: string;
  admissionStage: string;
  nextStep?: string;
  error: unknown;
  signal: AbortSignal;
  log: { warn: (message: string) => void };
}): Promise<void> {
  const { target, entry, runId, admissionStage, error, signal, log } = params;
  const operatorSource = entry.resumeAfterRestart?.operatorSource;
  const operatorRecoveryUnavailableReason =
    operatorSource?.kind === "unavailable" ? operatorSource.reason : undefined;
  const diagnostic = truncateSessionRunError(
    sanitizeSessionRunError(
      `${readErrorName(error) ?? "Error"}: ${formatErrorMessageWithCode(error)}`,
    ),
    512,
  );
  log.warn(
    truncateSessionRunError(
      sanitizeSessionRunError(
        `Skipped restart resume for ${target.sessionKey}: ${diagnostic} ${JSON.stringify({ sessionId: entry.sessionId, runId, admissionStage, operatorRecoveryUnavailableReason })}`,
      ),
      2048,
    ),
  );
  try {
    const reason =
      error instanceof OperatorRefusalError
        ? operatorRefusalText(error.refusal, "resume this run after the Gateway restarted")
        : `The Gateway restarted, but this run could not resume. ${diagnostic} Resolve this error, then send a new message to continue.`;
    await recordGatewaySessionRunFailure({
      target: {
        ...target,
        sessionId: entry.sessionId,
        expectedOwner: {
          lifecycleRevision: entry.lifecycleRevision,
          activeWriterRunId: entry.activeWriterRunId,
        },
      },
      runId: `restart-resume:${runId ?? `${entry.sessionId}:${entry.updatedAt}`}`,
      error: diagnostic,
      notice: `Before retrying, check whether earlier actions took effect or any workers are still running. ${params.nextStep ?? reason}`,
      assertCommitAllowed: () => signal.throwIfAborted(),
    });
  } catch (noticeError) {
    signal.throwIfAborted();
    // Independently authorized queued inputs still continue if this notice cannot persist.
    log.warn(
      `Restart resume failure notice could not be recorded for ${target.sessionKey}: ${truncateSessionRunError(sanitizeSessionRunError(noticeError), 512)}`,
    );
  }
}

/** Observe the admitted input through completion before releasing its retained authority. */
export async function acceptRestartResumeReceipt(
  receipt: SessionEventReceipt,
  sessionKey: string,
  authority: { release: () => void } | undefined,
  log: { warn: (message: string) => void },
): Promise<void> {
  void receipt.settled
    .then((outcome) => {
      if (outcome.status === "failed") {
        log.warn(
          `Restart resume input failed for ${sessionKey}: ${outcome.error ?? "unknown error"}`,
        );
      }
    })
    .finally(() => authority?.release())
    .catch((error: unknown) => {
      log.warn(`Restart resume input failed for ${sessionKey}: ${String(error)}`);
    });
  const accepted = await receipt.accepted;
  if (!accepted.ok) {
    throw accepted.cause ?? new Error(accepted.error);
  }
}
