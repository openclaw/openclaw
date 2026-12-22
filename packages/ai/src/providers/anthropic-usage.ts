import { asNonNegativeFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import type { AnthropicMessagesCompat, Model, Usage } from "../types.js";

const ANTHROPIC_FAST_MODE_COST_MULTIPLIER = 2;

export function applyAnthropicFastModePricing<T extends Model>(model: T): T {
  const scaleRates = (rates: Model["cost"]) => ({
    input: rates.input * ANTHROPIC_FAST_MODE_COST_MULTIPLIER,
    output: rates.output * ANTHROPIC_FAST_MODE_COST_MULTIPLIER,
    cacheRead: rates.cacheRead * ANTHROPIC_FAST_MODE_COST_MULTIPLIER,
    cacheWrite: rates.cacheWrite * ANTHROPIC_FAST_MODE_COST_MULTIPLIER,
  });
  return {
    ...model,
    cost: {
      ...scaleRates(model.cost),
      ...(model.cost.tieredPricing
        ? {
            tieredPricing: model.cost.tieredPricing.map((tier) => ({
              ...tier,
              ...scaleRates(tier),
            })),
          }
        : {}),
    },
  };
}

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
  const writes = readAnthropicCacheWriteUsage(usage);
  return {
    input: readAnthropicUsageTokenCount(usage.input_tokens),
    output: readAnthropicUsageTokenCount(usage.output_tokens),
    cacheRead: readAnthropicUsageTokenCount(usage.cache_read_input_tokens ?? missingCacheTokens),
    cacheWrite: readAnthropicUsageTokenCount(
      usage.cache_creation_input_tokens ?? sumCacheWrites(writes) ?? missingCacheTokens,
    ),
    ...writes,
  };
}

function sumCacheWrites({ cacheWrite5m, cacheWrite1h }: AnthropicCacheWriteUsage) {
  return cacheWrite5m !== undefined && cacheWrite1h !== undefined
    ? cacheWrite5m + cacheWrite1h
    : undefined;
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
  return promptSnapshot(readAnthropicBilledUsage(usage, 0));
}

function promptSnapshot({
  input,
  cacheRead,
  cacheWrite,
}: Partial<AnthropicBilledUsage>): AnthropicPromptUsageSnapshot | undefined {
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

function readAnthropicCompactionBilledUsage(iterations: unknown): AnthropicBilledUsage | undefined {
  if (!Array.isArray(iterations) || iterations.length === 0) {
    return undefined;
  }
  let sawCompaction = false;
  const billed: AnthropicBilledUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
  for (const iteration of iterations) {
    const resolved = readAnthropicIterationUsage(iteration);
    if (!resolved) {
      return undefined;
    }
    sawCompaction ||= iteration.type === "compaction";
    for (const key of BILLED_USAGE_KEYS) {
      const value = resolved[key];
      if (value !== undefined) {
        billed[key] = (billed[key] ?? 0) + value;
      }
    }
  }
  return sawCompaction ? billed : undefined;
}

// Keep raw wire counters separate from derived billing values across sparse deltas.
const measuredUsage = new WeakMap<Usage, { input?: number; cacheWrite?: number }>();

function reconcileReportedUsage(
  target: Usage,
  usage: AnthropicUsagePayload,
  inclusive: boolean,
  start = false,
) {
  const measured: { input?: number; cacheWrite?: number } = start
    ? {}
    : (measuredUsage.get(target) ?? {});
  const reported = readAnthropicBilledUsage(usage, start ? 0 : undefined);
  if (reported.input !== undefined) {
    measured.input = reported.input;
  }
  if (usage.cache_creation_input_tokens != null && reported.cacheWrite !== undefined) {
    measured.cacheWrite = reported.cacheWrite;
  }
  measuredUsage.set(target, measured);
  if (inclusive && measured.input !== undefined) {
    reported.input = Math.max(0, measured.input - (reported.cacheRead ?? target.cacheRead));
  }
  if (
    !start &&
    usage.cache_creation_input_tokens == null &&
    (reported.cacheWrite5m !== undefined || reported.cacheWrite1h !== undefined)
  ) {
    reported.cacheWrite =
      measured.cacheWrite ??
      sumCacheWrites({
        cacheWrite5m: reported.cacheWrite5m ?? target.cacheWrite5m,
        cacheWrite1h: reported.cacheWrite1h ?? target.cacheWrite1h,
      }) ??
      reported.cacheWrite;
  }
  return reported;
}

/** Record independent billing buckets without treating zero placeholders as context proof. */
export function applyAnthropicMessageStartUsage(
  target: Usage,
  reportedPayload: AnthropicUsagePayload,
  model?: { compat?: AnthropicMessagesCompat },
): AnthropicPromptUsageSnapshot | undefined {
  const resolved = reconcileReportedUsage(
    target,
    reportedPayload,
    model?.compat?.inputTokensIncludeCacheRead === true,
    true,
  );
  const promptUsage = promptSnapshot(resolved);
  const promptTokens = promptUsage
    ? promptUsage.input + promptUsage.cacheRead + promptUsage.cacheWrite
    : 0;
  applyAnthropicBilledUsage(target, resolved);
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
  const billedIterations = readAnthropicCompactionBilledUsage(reportedUsage.iterations);
  const reported = reconcileReportedUsage(
    target,
    reportedUsage,
    model?.compat?.inputTokensIncludeCacheRead === true,
  );
  // Iteration totals replace blended counters; omitted TTL buckets keep top-level reports.
  applyAnthropicBilledUsage(target, { ...reported, ...billedIterations });
  const iterationUsage = readLastAnthropicIterationUsage(reportedUsage);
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
        readAnthropicPromptUsageSnapshot(reportedUsage) !== undefined))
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
