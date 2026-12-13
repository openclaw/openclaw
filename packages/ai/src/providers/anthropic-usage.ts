import { asNonNegativeFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import type { AnthropicMessagesCompat, Usage } from "../types.js";

type AnthropicUsagePayload = {
  input_tokens?: unknown;
  output_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  cache_creation?: unknown;
  iterations?: unknown;
};

export type AnthropicCacheWriteUsage = {
  cacheWrite5m?: number;
  cacheWrite1h?: number;
};

export type AnthropicPromptUsageSnapshot = {
  input: number;
  cacheRead: number;
  cacheWrite: number;
};

export type AnthropicIterationUsageSnapshot = {
  contextPromptTokens: number;
  totalTokens: number;
};

export type AnthropicIterationUsageResult =
  | { state: "absent" }
  | { state: "invalid" }
  | { state: "valid"; usage: AnthropicIterationUsageSnapshot };

type AnthropicBilledUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
  cacheWrite5m?: number;
};

const BILLED_USAGE_KEYS = [
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
  "cacheWrite1h",
  "cacheWrite5m",
] as const;

function readAnthropicBilledUsage(
  usage: AnthropicUsagePayload,
  missingCacheTokens?: 0,
): Partial<AnthropicBilledUsage> {
  return {
    input: readAnthropicUsageTokenCount(usage.input_tokens),
    output: readAnthropicUsageTokenCount(usage.output_tokens),
    cacheRead: readAnthropicUsageTokenCount(usage.cache_read_input_tokens ?? missingCacheTokens),
    cacheWrite: readAnthropicUsageTokenCount(
      usage.cache_creation_input_tokens ?? missingCacheTokens,
    ),
    ...readAnthropicCacheWriteUsage(usage),
  };
}

function applyAnthropicBilledUsage(target: Usage, resolved: Partial<AnthropicBilledUsage>): void {
  for (const key of BILLED_USAGE_KEYS) {
    const value = resolved[key];
    if (value !== undefined) {
      target[key] = value;
    }
  }
  target.totalTokens = target.input + target.output + target.cacheRead + target.cacheWrite;
}

function readAnthropicIterationUsage(value: unknown): AnthropicBilledUsage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const { input, output, cacheRead, cacheWrite, cacheWrite1h, cacheWrite5m } =
    readAnthropicBilledUsage(value);
  if (
    input === undefined ||
    output === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined
  ) {
    return undefined;
  }
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    cacheWrite1h,
    cacheWrite5m,
  };
}

export function readAnthropicUsageTokenCount(value: unknown): number | undefined {
  return asNonNegativeFiniteNumber(value);
}

export function readAnthropicCacheWriteUsage(
  usage: AnthropicUsagePayload,
): AnthropicCacheWriteUsage {
  if (!usage.cache_creation || typeof usage.cache_creation !== "object") {
    return {};
  }
  const cacheCreation = usage.cache_creation as Record<string, unknown>;
  const cacheWrite5m = readAnthropicUsageTokenCount(cacheCreation.ephemeral_5m_input_tokens);
  const cacheWrite1h = readAnthropicUsageTokenCount(cacheCreation.ephemeral_1h_input_tokens);
  return {
    ...(cacheWrite5m !== undefined ? { cacheWrite5m } : {}),
    ...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
  };
}

export function readAnthropicPromptUsageSnapshot(
  usage: AnthropicUsagePayload,
): AnthropicPromptUsageSnapshot | undefined {
  const input = readAnthropicUsageTokenCount(usage.input_tokens);
  const cacheRead =
    usage.cache_read_input_tokens == null
      ? 0
      : readAnthropicUsageTokenCount(usage.cache_read_input_tokens);
  const cacheWrite =
    usage.cache_creation_input_tokens == null
      ? 0
      : readAnthropicUsageTokenCount(usage.cache_creation_input_tokens);
  if (input === undefined || cacheRead === undefined || cacheWrite === undefined) {
    return undefined;
  }
  return { input, cacheRead, cacheWrite };
}

export function readLastAnthropicIterationUsage(
  usage: AnthropicUsagePayload,
): AnthropicIterationUsageResult {
  if (usage.iterations == null) {
    return { state: "absent" };
  }
  if (!Array.isArray(usage.iterations) || usage.iterations.length === 0) {
    return { state: "invalid" };
  }
  // Anthropic documents the final iteration as the true context window.
  // Top-level cache fields remain cumulative billing totals across iterations.
  const iteration = readAnthropicIterationUsage(usage.iterations.at(-1));
  if (!iteration) {
    return { state: "invalid" };
  }
  const contextPromptTokens = iteration.input + iteration.cacheRead + iteration.cacheWrite;
  return {
    state: "valid",
    usage: {
      contextPromptTokens,
      totalTokens: contextPromptTokens + iteration.output,
    },
  };
}

// Responses whose start or delta usage carried a valid cache read count.
const reportedCacheReads = new WeakSet<Usage>();

/**
 * A placeholder zero is not a measured read: until some usage event of the response reports a valid
 * `cache_read_input_tokens`, the read stays unmeasured. An explicit zero is measured.
 */
function settleAnthropicCacheTelemetry(target: Usage, usage: AnthropicUsagePayload): void {
  if (readAnthropicUsageTokenCount(usage.cache_read_input_tokens) !== undefined) {
    reportedCacheReads.add(target);
  }
  if (reportedCacheReads.has(target)) {
    if (target.cacheTelemetry?.state === "unavailable") {
      delete target.cacheTelemetry;
    }
  } else {
    target.cacheTelemetry = { state: "unavailable" };
  }
}

/** Rewrite inclusive `input_tokens` to the uncached bucket; omitted cache reads keep the last report. */
function excludeCacheReadFromInput(
  target: Usage,
  usage: AnthropicUsagePayload,
): AnthropicUsagePayload {
  const input = readAnthropicUsageTokenCount(usage.input_tokens);
  if (input === undefined) {
    return usage;
  }
  const cacheRead = readAnthropicUsageTokenCount(usage.cache_read_input_tokens) ?? target.cacheRead;
  return { ...usage, input_tokens: Math.max(0, input - cacheRead) };
}

/** Record independent billing buckets without treating zero placeholders as context proof. */
export function applyAnthropicMessageStartUsage(
  target: Usage,
  reportedPayload: AnthropicUsagePayload,
  model?: { compat?: AnthropicMessagesCompat },
): AnthropicPromptUsageSnapshot | undefined {
  const payload = model?.compat?.inputTokensIncludeCacheRead
    ? excludeCacheReadFromInput(target, reportedPayload)
    : reportedPayload;
  const promptUsage = readAnthropicPromptUsageSnapshot(payload);
  const promptTokens = promptUsage
    ? promptUsage.input + promptUsage.cacheRead + promptUsage.cacheWrite
    : 0;
  const resolved = readAnthropicBilledUsage(payload, 0);
  applyAnthropicBilledUsage(target, resolved);
  settleAnthropicCacheTelemetry(target, reportedPayload);
  if (promptTokens > 0 && resolved.output !== undefined) {
    target.contextUsage = {
      state: "available",
      promptTokens,
      totalTokens: promptTokens + target.output,
    };
  }
  return promptTokens > 0 ? promptUsage : undefined;
}

/** Keep billing and context distinct; omitted usage preserves the last snapshot. */
export function applyAnthropicMessageDeltaUsage(
  target: Usage,
  reportedUsage: AnthropicUsagePayload | undefined,
  messageStartPromptUsage: AnthropicPromptUsageSnapshot | undefined,
  model?: { compat?: AnthropicMessagesCompat },
): void {
  if (!reportedUsage) {
    return;
  }
  const usage = model?.compat?.inputTokensIncludeCacheRead
    ? excludeCacheReadFromInput(target, reportedUsage)
    : reportedUsage;
  const reported = readAnthropicBilledUsage(usage);
  applyAnthropicBilledUsage(target, reported);
  settleAnthropicCacheTelemetry(target, reportedUsage);
  const iterationUsage = readLastAnthropicIterationUsage(usage);
  if (iterationUsage.state === "valid") {
    target.contextUsage = {
      state: "available",
      promptTokens: iterationUsage.usage.contextPromptTokens,
      totalTokens: iterationUsage.usage.totalTokens,
    };
  } else if (iterationUsage.state === "invalid") {
    target.contextUsage = { state: "unavailable" };
  } else if (
    reported.output !== undefined &&
    (messageStartPromptUsage !== undefined ||
      ((reported.cacheRead !== undefined || reported.cacheWrite !== undefined) &&
        readAnthropicPromptUsageSnapshot(usage) !== undefined))
  ) {
    const promptTokens = target.input + target.cacheRead + target.cacheWrite;
    target.contextUsage = {
      state: "available",
      promptTokens,
      totalTokens: promptTokens + target.output,
    };
  } else {
    target.contextUsage = { state: "unavailable" };
  }
}
