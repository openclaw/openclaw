import { isAbortError } from "../../infra/abort-signal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import type { ResolvedCliBackend } from "../cli-backends.js";
import type { CliOutput } from "../cli-output-contracts.js";
import { extractCliErrorMessage } from "../cli-output.js";
import {
  coerceToFailoverError,
  FailoverError,
  isFailoverError,
  resolveFailoverStatus,
} from "../failover-error.js";
import { isPeriodicUsageLimitErrorMessage } from "../failover/message-patterns.js";
import type { PreparedCliRunContext } from "./types.js";

type CliResumeAttempt = {
  // Option name the backend was invoked with, e.g. --resume-session-at.
  resumeAtArg?: string;
  // Checkpoint value that option carried, when the attempt targeted one.
  resumeCheckpointId?: string;
};

type CliExitFailoverErrorParams = {
  context: Pick<FailoverError, "provider" | "model" | "sessionId" | "lane">;
  candidates: readonly string[];
  retryEmptyFailure: boolean;
  resumeAtArg?: string;
  resumeCheckpointId?: string;
  classifyErrorCode?: ResolvedCliBackend["classifyErrorCode"];
};

export function createCliFailoverError(
  message: string,
  reason: FailoverError["reason"],
  context: Pick<FailoverError, "provider" | "model" | "sessionId" | "lane">,
  options?: Pick<FailoverError, "cause" | "cliTimeout" | "code" | "timeout">,
): FailoverError {
  return new FailoverError(message, {
    reason,
    ...context,
    status: resolveFailoverStatus(reason),
    ...options,
  });
}

export function resolveCliRunError(error: unknown, context: PreparedCliRunContext): unknown {
  const { params } = context;
  const failover = coerceToFailoverError(error, {
    provider: params.provider,
    model: context.modelId,
    sessionId: params.sessionId,
    lane: params.lane,
  });
  return failover ?? error;
}

// A refused stream may already have started a native session; the runner decides whether to keep it.
const refusedStreamOutputs = new WeakMap<FailoverError, CliOutput>();

/** Refuses unparseable CLI output while retaining the stream's partial facts for the runner. */
export function createCliStreamRefusalError(
  message: string,
  context: Pick<FailoverError, "provider" | "model" | "sessionId" | "lane">,
  output: CliOutput | null | undefined,
  options?: Pick<FailoverError, "code">,
): FailoverError {
  const error = createCliFailoverError(message, "format", context, options);
  if (output) {
    refusedStreamOutputs.set(error, output);
  }
  return error;
}

export function readCliStreamRefusalOutput(error: unknown): CliOutput | undefined {
  return error instanceof FailoverError ? refusedStreamOutputs.get(error) : undefined;
}

/** Adds the run's tool facts to a refused stream's partial output, as a returned turn carries them. */
export function recordCliStreamRefusalToolEffects(
  error: unknown,
  effects: Pick<CliOutput, "toolSummary" | "acceptedSessionSpawns">,
): void {
  const output = readCliStreamRefusalOutput(error);
  if (output && error instanceof FailoverError) {
    refusedStreamOutputs.set(error, { ...output, ...effects });
  }
}

// Cools down only the account that ran. `rateLimitResetAt` would also hold back scheduled
// retries, which can run on the next account before this one resets.
const planLimitResets = new WeakMap<FailoverError, number>();

/** Keeps the plan reset when the failed result is itself a usage-limit notice, not another 429. */
export function recordCliPlanLimitReset(
  error: FailoverError,
  output: Pick<CliOutput, "errorText" | "planLimitResetAt"> | null | undefined,
): FailoverError {
  if (
    output?.planLimitResetAt !== undefined &&
    error.reason === "rate_limit" &&
    // On a failed exit the error message can come from stderr instead of this result.
    isPeriodicUsageLimitErrorMessage(output.errorText ?? "")
  ) {
    planLimitResets.set(error, output.planLimitResetAt);
  }
  return error;
}

export function readCliPlanLimitRetryAfterMs(error: unknown): number | undefined {
  const resetAt = error instanceof FailoverError ? planLimitResets.get(error) : undefined;
  const retryAfterMs = (resetAt ?? 0) - Date.now();
  return retryAfterMs > 0 ? retryAfterMs : undefined;
}

// Auth refusals of a warm process before any model or tool work; a fresh process may retry once.
const reusedProcessAuthFailures = new WeakSet<FailoverError>();

export function markCliReusedProcessAuthFailure(error: FailoverError): void {
  reusedProcessAuthFailures.add(error);
}

export function isCliReusedProcessAuthFailure(error: unknown): error is FailoverError {
  return error instanceof FailoverError && reusedProcessAuthFailures.has(error);
}

export function resolveCliResumeAtError(
  error: unknown,
  resumeAt: CliResumeAttempt | undefined,
  context: CliExitFailoverErrorParams["context"],
): FailoverError | undefined {
  if (isFailoverError(error) || isAbortError(error)) {
    return undefined;
  }
  const message = formatErrorMessage(error).toLowerCase();
  // Older CLIs reject the resume option itself as unknown; Claude Code rejects
  // a checkpoint its transcript compacted away by naming the checkpoint uuid.
  const rejectedOption = Boolean(
    resumeAt?.resumeAtArg &&
    message.includes(resumeAt.resumeAtArg.toLowerCase()) &&
    /\b(?:unknown|unexpected|unrecognized)\b|\bnot\s+recognized\b/.test(message),
  );
  const rejectedCheckpoint = Boolean(
    resumeAt?.resumeCheckpointId &&
    message.includes(resumeAt.resumeCheckpointId.toLowerCase()) &&
    /\bno\s+message\s+found\s+with\s+message\.uuid\b/.test(message),
  );
  if (!rejectedOption && !rejectedCheckpoint) {
    return undefined;
  }
  // A rejected local option is already a recovery fact; provider policy must
  // not materialize before the caller can use its remaining retry budget.
  return createCliFailoverError(
    "CLI backend cannot resume from the stored checkpoint.",
    "session_expired",
    context,
    { code: "cli_resume_at_unsupported", cause: error },
  );
}

export function createCliExitFailoverError(params: CliExitFailoverErrorParams): FailoverError {
  const candidates = params.candidates.map((candidate) => candidate.trim()).filter(Boolean);
  const structuredError =
    candidates.map((candidate) => extractCliErrorMessage(candidate)).find(Boolean) ?? null;
  const resumeAtError = resolveCliResumeAtError(
    structuredError || candidates[0] || "CLI failed.",
    { resumeAtArg: params.resumeAtArg, resumeCheckpointId: params.resumeCheckpointId },
    params.context,
  );
  if (resumeAtError) {
    return resumeAtError;
  }
  const classified = [structuredError, ...candidates]
    .flatMap((candidate) => (candidate ? [coerceToFailoverError(candidate, params.context)] : []))
    .find((error) => error !== null);
  const message = structuredError || classified?.message || candidates[0] || "CLI failed.";
  const reason = classified?.reason ?? "unknown";
  const code =
    reason === "context_overflow"
      ? "cli_context_overflow"
      : candidates.length === 0 && params.retryEmptyFailure
        ? "cli_unknown_empty_failure"
        : params.classifyErrorCode?.(message);
  return createCliFailoverError(message, reason, params.context, { code });
}
