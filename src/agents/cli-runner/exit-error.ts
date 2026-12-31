import { isFutureDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { isAbortError } from "../../infra/abort-signal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { isChildInputClosedError } from "../../process/supervisor/adapters/child-stdin.js";
import { readStandaloneClaudeLimitReset } from "../../shared/claude-cli-usage-limit.js";
import { CLAUDE_FIVE_HOUR_LIMIT_CODE } from "../../shared/provider-run-failure-shape.js";
import type { ResolvedCliBackend } from "../cli-backends.js";
import type { CliOutput } from "../cli-output-contracts.js";
import { extractCliErrorMessage } from "../cli-output.js";
import {
  coerceToFailoverError,
  FailoverError,
  getFailoverHttpStatus,
  isFailoverError,
  resolveFailoverReasonFromError,
  resolveFailoverStatus,
} from "../failover-error.js";
import { CLI_INPUT_CLOSED_CODE, CLI_INPUT_CLOSED_TEXT } from "../failover/error.js";
import { resolveRetryAfterMs } from "../failover/retry-evidence.js";
import { readCliExitUsage, withCliExitUsage } from "./exit-usage.js";

type CliResumeAttempt = {
  resumeAtArg?: string;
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
  options?: Pick<FailoverError, "cause" | "cliTimeout" | "code" | "timeout" | "rawError">,
): FailoverError {
  const nowMs = Date.now();
  const claudeLimit = reason === "rate_limit" && context.provider === "claude-cli";
  const rawError = options?.rawError ?? message;
  // Anchor relative delays before another fallback can move the retry time.
  const retryAfterMs = reason === "rate_limit" ? resolveRetryAfterMs(rawError, nowMs) : undefined;
  const resetAt = retryAfterMs === undefined ? undefined : nowMs + retryAfterMs;
  const window = claudeLimit ? readStandaloneClaudeLimitReset(rawError) : undefined;
  return new FailoverError(message, {
    rateLimitResetAt: isFutureDateTimestampMs(resetAt, { nowMs }) ? resetAt : undefined,
    reason,
    ...context,
    status: resolveFailoverStatus(reason),
    ...options,
    code:
      options?.code ??
      ((window?.kind ?? window?.plan)?.toLowerCase() === "5-hour"
        ? CLAUDE_FIVE_HOUR_LIMIT_CODE
        : undefined),
  });
}

export function resolveCliRunError(
  error: unknown,
  context: CliExitFailoverErrorParams["context"],
): unknown {
  const failover =
    isChildInputClosedError(error) &&
    !isFailoverError(error) &&
    getFailoverHttpStatus(error) === undefined
      ? createCliFailoverError(CLI_INPUT_CLOSED_TEXT, "unknown", context, {
          code: CLI_INPUT_CLOSED_CODE,
          cause: error,
        })
      : coerceToFailoverError(error, context);
  return failover && failover !== error
    ? withCliExitUsage(failover, readCliExitUsage(error))
    : (failover ?? error);
}

const refusedStreamOutputs = new WeakMap<FailoverError, CliOutput>();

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

export function recordCliStreamRefusalToolEffects(
  error: unknown,
  effects: Pick<CliOutput, "toolSummary" | "acceptedSessionSpawns">,
): void {
  const output = readCliStreamRefusalOutput(error);
  if (output && error instanceof FailoverError) {
    refusedStreamOutputs.set(error, { ...output, ...effects });
  }
}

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
  let classified: { message: string; reason: FailoverError["reason"] } | undefined;
  for (const candidate of [structuredError, ...candidates]) {
    if (!candidate) {
      continue;
    }
    const reason = resolveFailoverReasonFromError(candidate, params.context.provider);
    if (reason) {
      classified = { message: candidate, reason };
      break;
    }
  }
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
