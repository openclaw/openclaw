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

function lastIteration(usage: AnthropicUsagePayload) {
  if (usage.iterations == null) {
    return undefined;
  }
  return Array.isArray(usage.iterations)
    ? (readAnthropicIterationUsage(usage.iterations.at(-1)) ?? null)
    : null;
}

function iterationSnapshot(
  iteration: AnthropicBilledUsage,
  inclusive = false,
): AnthropicIterationUsageSnapshot {
  const input = inclusive ? Math.max(0, iteration.input - iteration.cacheRead) : iteration.input;
  const contextPromptTokens = input + iteration.cacheRead + iteration.cacheWrite;
  return { contextPromptTokens, totalTokens: contextPromptTokens + iteration.output };
}

export function readLastAnthropicIterationUsage(
  usage: AnthropicUsagePayload,
): AnthropicIterationUsageResult {
  const iteration = lastIteration(usage);
  if (iteration === undefined) {
    return { state: "absent" };
  }
  return iteration ? { state: "valid", usage: iterationSnapshot(iteration) } : { state: "invalid" };
}

const STREAM_COUNTERS = [
  ["input", "input_tokens"],
  ["output", "output_tokens"],
  ["cacheRead", "cache_read_input_tokens"],
  ["cacheWrite", "cache_creation_input_tokens"],
] as const;

type StreamCounters = Pick<AnthropicBilledUsage, (typeof STREAM_COUNTERS)[number][0]>;
type AnthropicStreamUsage = {
  measured: Partial<Record<keyof StreamCounters, number | null>>;
  read: boolean;
  context: "absent" | "snapshot" | "single" | StreamCounters;
};
const streamUsage = new WeakMap<Usage, AnthropicStreamUsage>();

function recordStreamCounters(stream: AnthropicStreamUsage, usage: AnthropicUsagePayload) {
  for (const [key, field] of STREAM_COUNTERS) {
    if (usage[field] === undefined || (key !== "output" && usage[field] === null)) {
      continue;
    }
    const value = readAnthropicUsageTokenCount(usage[field]);
    if (stream.context === "single" && key !== "output" && stream.measured[key] !== value) {
      stream.context = "snapshot";
    }
    stream.measured[key] = value ?? null;
  }
  stream.read ||= stream.measured.cacheRead != null;
}

function settleAnthropicStreamUsage(
  target: Usage,
  usage: AnthropicUsagePayload,
  reported: Partial<AnthropicBilledUsage>,
  inclusive: boolean,
): boolean {
  const stream: AnthropicStreamUsage = streamUsage.get(target) ?? {
    measured: {},
    read: false,
    context: "absent",
  };
  recordStreamCounters(stream, usage);
  const iteration = lastIteration(usage);
  if (iteration) {
    const { contextPromptTokens, totalTokens } = iterationSnapshot(iteration, inclusive);
    target.contextUsage = { state: "available", promptTokens: contextPromptTokens, totalTokens };
    stream.context =
      Array.isArray(usage.iterations) && usage.iterations.length === 1 ? iteration : "snapshot";
  } else if (iteration === null) {
    target.contextUsage = { state: "unavailable" };
    stream.context = "snapshot";
  }
  if (typeof stream.context === "object") {
    const single = stream.context;
    const { measured } = stream;
    if (
      STREAM_COUNTERS.some(([key]) => measured[key] !== undefined && measured[key] !== single[key])
    ) {
      stream.context = "snapshot";
    } else if (STREAM_COUNTERS.every(([key]) => measured[key] === single[key])) {
      stream.context = "single";
    }
  }
  if (
    stream.context === "single" &&
    target.contextUsage?.state === "available" &&
    reported.output !== undefined
  ) {
    const { promptTokens, totalTokens } = target.contextUsage;
    const nextTotal = promptTokens + reported.output;
    if (nextTotal > totalTokens) {
      target.contextUsage = { state: "available", promptTokens, totalTokens: nextTotal };
    }
  }
  applyAnthropicBilledUsage(target, reported);
  streamUsage.set(target, stream);
  if (!stream.read) {
    target.cacheTelemetry = { state: "unavailable" };
  } else if (stream.context === "absent") {
    target.cacheTelemetry = { state: "available" };
  } else {
    delete target.cacheTelemetry;
  }
  return stream.context !== "absent";
}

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

export function applyAnthropicMessageStartUsage(
  target: Usage,
  reportedPayload: AnthropicUsagePayload,
  model?: { compat?: AnthropicMessagesCompat },
): AnthropicPromptUsageSnapshot | undefined {
  const inclusive = model?.compat?.inputTokensIncludeCacheRead === true;
  const payload = inclusive ? excludeCacheReadFromInput(target, reportedPayload) : reportedPayload;
  const promptUsage = readAnthropicPromptUsageSnapshot(payload);
  const promptTokens = promptUsage
    ? promptUsage.input + promptUsage.cacheRead + promptUsage.cacheWrite
    : 0;
  const resolved = readAnthropicBilledUsage(payload, 0);
  const hasIterations = settleAnthropicStreamUsage(target, reportedPayload, resolved, inclusive);
  if (!hasIterations && promptTokens > 0 && resolved.output !== undefined) {
    target.contextUsage = {
      state: "available",
      promptTokens,
      totalTokens: promptTokens + target.output,
    };
  }
  return promptTokens > 0 ? promptUsage : undefined;
}

export function applyAnthropicMessageDeltaUsage(
  target: Usage,
  reportedUsage: AnthropicUsagePayload | undefined,
  messageStartPromptUsage: AnthropicPromptUsageSnapshot | undefined,
  model?: { compat?: AnthropicMessagesCompat },
): void {
  if (!reportedUsage) {
    return;
  }
  const inclusive = model?.compat?.inputTokensIncludeCacheRead === true;
  const usage = inclusive ? excludeCacheReadFromInput(target, reportedUsage) : reportedUsage;
  const reported = readAnthropicBilledUsage(usage);
  if (settleAnthropicStreamUsage(target, reportedUsage, reported, inclusive)) {
    return;
  }
  if (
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
