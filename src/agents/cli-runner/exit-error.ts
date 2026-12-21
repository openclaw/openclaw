import { isAbortError } from "../../infra/abort-signal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import type { ResolvedCliBackend } from "../cli-backends.js";
import type { CliOutput, CliPlanLimit } from "../cli-output-contracts.js";
import { extractCliErrorMessage } from "../cli-output.js";
import {
  coerceToFailoverError,
  FailoverError,
  isFailoverError,
  resolveFailoverStatus,
} from "../failover-error.js";
import { isPeriodicUsageLimitErrorMessage } from "../failover/message-patterns.js";
import { readCliExitUsage, withCliExitUsage } from "./exit-usage.js";
import type { PreparedCliRunContext } from "./types.js";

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

const planLimits = new WeakMap<FailoverError, CliPlanLimit>();

export function recordCliPlanLimitReset(
  error: FailoverError,
  output: Pick<CliOutput, "errorText" | "planLimit"> | null | undefined,
): FailoverError {
  if (
    output?.planLimit !== undefined &&
    error.reason === "rate_limit" &&
    isPeriodicUsageLimitErrorMessage(output.errorText ?? "")
  ) {
    planLimits.set(error, output.planLimit);
  }
  return error;
}

export function readCliPlanLimitCooldown(error: unknown): {
  retryAfterMs?: number;
  cooldownScope?: "all-models";
} {
  const limit = error instanceof FailoverError ? planLimits.get(error) : undefined;
  if (!limit) {
    return {};
  }
  const retryAfterMs = limit.resetAt - Date.now();
  return {
    ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
    ...(limit.cooldownScope ? { cooldownScope: limit.cooldownScope } : {}),
  };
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
