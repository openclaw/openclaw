import {
  asFiniteNumber,
  asNonNegativeFiniteNumber,
  asPositiveFiniteNumber,
} from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { createZeroUsage } from "../../packages/ai/src/utils/usage.js";
import type { Usage } from "../llm/types.js";

export type ContextUsage = NonNullable<Usage["contextUsage"]>;

export const USAGE_COST_COMPONENTS = ["input", "output", "cacheRead", "cacheWrite"] as const;

export const COMPACTION_ATTEMPT_CUSTOM_TYPE = "openclaw.compaction-attempt";

type PromptTokenDetails = {
  cached_tokens?: number;
  cache_write_tokens?: number;
  cache_creation_input_tokens?: number;
};

type UsageTokenFields = {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  cacheWrite5m?: number;
  cacheTelemetry?: Usage["cacheTelemetry"];
  cacheUnmeasuredInput?: number;
  contextUsage?: ContextUsage;
  usageReport?: Usage["usageReport"];
  reasoningTokens?: number;
  total?: number;
};

export type UsageLike = UsageTokenFields & {
  inputTokens?: number;
  outputTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_1h_input_tokens?: number };
  reasoning_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
  output_tokens_details?: { reasoning_tokens?: number; thinking_tokens?: number };
  cached_tokens?: number;
  input_tokens_details?: PromptTokenDetails;
  prompt_tokens_details?: PromptTokenDetails;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  cached?: number;
  totalTokens?: number;
  total_tokens?: number;
  cache_read?: number;
  cache_write?: number;
  prompt_n?: number;
  predicted_n?: number;
  timings?: {
    prompt_n?: number;
    predicted_n?: number;
  };
  cost?: Partial<Usage["cost"]>;
};

export type NormalizedUsage = UsageTokenFields & {
  cost?: Pick<Usage["cost"], "total" | "totalOrigin"> &
    Partial<Pick<Usage["cost"], "input" | "output" | "cacheRead" | "cacheWrite">>;
  costStatus?: Usage["cost"]["status"];
};

export type OpenAiChatCompletionsUsage = ReturnType<typeof toOpenAiChatCompletionsUsage>;

export type AssistantUsageSnapshot = Usage;

export function makeZeroUsageSnapshot(): AssistantUsageSnapshot {
  return createZeroUsage();
}

export function makeAssistantUsageSnapshot(pending: NormalizedUsage): AssistantUsageSnapshot {
  const input = pending.input ?? 0;
  const output = pending.output ?? 0;
  const cacheRead = pending.cacheRead ?? 0;
  const cacheWrite = pending.cacheWrite ?? 0;
  const usage = {
    ...makeZeroUsageSnapshot(),
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(pending.cacheTelemetry ? { cacheTelemetry: { ...pending.cacheTelemetry } } : {}),
    ...(pending.cacheUnmeasuredInput !== undefined
      ? { cacheUnmeasuredInput: pending.cacheUnmeasuredInput }
      : {}),
    ...(pending.cacheWrite1h !== undefined ? { cacheWrite1h: pending.cacheWrite1h } : {}),
    ...(pending.cacheWrite5m !== undefined ? { cacheWrite5m: pending.cacheWrite5m } : {}),
    ...(pending.contextUsage ? { contextUsage: { ...pending.contextUsage } } : {}),
    ...(pending.usageReport ? { usageReport: { ...pending.usageReport } } : {}),
    totalTokens: pending.total ?? input + output + cacheRead + cacheWrite,
    ...(pending.reasoningTokens !== undefined ? { reasoningTokens: pending.reasoningTokens } : {}),
  };
  Object.assign(
    usage.cost,
    pending.cost,
    pending.costStatus ? { status: pending.costStatus } : undefined,
  );
  return usage;
}

export function hasNonzeroUsage(usage?: NormalizedUsage | null): usage is NormalizedUsage {
  if (!usage || usage.usageReport?.state === "unavailable") {
    return false;
  }
  return (
    [
      usage.input,
      usage.output,
      usage.cacheRead,
      usage.cacheWrite,
      usage.contextUsage?.state === "available" ? usage.contextUsage.promptTokens : undefined,
      usage.contextUsage?.state === "available" ? usage.contextUsage.totalTokens : undefined,
      usage.reasoningTokens,
      usage.total,
    ].some((v) => typeof v === "number" && Number.isFinite(v) && v > 0) ||
    usage.contextUsage?.state === "unavailable"
  );
}

export function hasBillableUsage(usage?: NormalizedUsage | null): usage is NormalizedUsage {
  return (
    usage?.usageReport?.state !== "unavailable" &&
    (usage?.usageReport?.state === "available" ||
      usage?.cost !== undefined ||
      hasNonzeroUsage(usage))
  );
}

export function hasRecordedUsageCost(value: unknown): boolean {
  const cost = asOptionalRecord(value);
  const total = asFiniteNumber(cost?.total);
  return (
    total !== undefined &&
    total >= 0 &&
    (total > 0 ||
      cost?.totalOrigin === "provider-billed" ||
      USAGE_COST_COMPONENTS.some((key) => (asFiniteNumber(cost?.[key]) ?? 0) !== 0))
  );
}

export function hasObservedModelUsage(usage?: NormalizedUsage | null): usage is NormalizedUsage {
  return (
    usage?.usageReport !== undefined || hasRecordedUsageCost(usage?.cost) || hasNonzeroUsage(usage)
  );
}

const normalizeTokenCount = (value: unknown): number | undefined => {
  const numeric = asFiniteNumber(value);
  return numeric === undefined
    ? undefined
    : Math.min(Math.max(0, Math.trunc(numeric)), Number.MAX_SAFE_INTEGER);
};

export function normalizeContextUsage(value: unknown): ContextUsage | undefined {
  const raw = asOptionalRecord(value);
  if (raw?.state !== "available") {
    return raw?.state === "unavailable" ? { state: "unavailable" } : undefined;
  }
  const promptTokens = normalizeTokenCount(raw.promptTokens);
  const totalTokens = normalizeTokenCount(raw.totalTokens);
  return promptTokens !== undefined && totalTokens !== undefined && totalTokens >= promptTokens
    ? { state: "available", promptTokens, totalTokens }
    : undefined;
}

// Only calls with prompt tokens can change the coverage of a nonempty
// prompt. A reported zero or output-only call still owns its costs and usage.
export function mergeCacheTelemetry(
  current: UsageTokenFields,
  call: UsageTokenFields,
): UsageTokenFields["cacheTelemetry"] {
  const priorPrompt = derivePromptTokens(current) !== undefined;
  const nextPrompt = derivePromptTokens(call) !== undefined;
  if (priorPrompt !== nextPrompt) {
    return nextPrompt ? call.cacheTelemetry : current.cacheTelemetry;
  }
  if (
    current.cacheTelemetry?.state === "unavailable" ||
    call.cacheTelemetry?.state === "unavailable"
  ) {
    return { state: "unavailable" };
  }
  if (priorPrompt && (!current.cacheTelemetry || !call.cacheTelemetry)) {
    return undefined;
  }
  return current.cacheTelemetry ?? call.cacheTelemetry;
}

// A missing read is different from a measured zero. A prior aggregate can
// already include measured calls, so carry its exact gap through nested sums.
export function unmeasuredCacheInput(usage: UsageTokenFields): number {
  if (usage.cacheTelemetry?.state === "unavailable") {
    return usage.cacheUnmeasuredInput ?? (usage.input ?? 0) + (usage.cacheWrite ?? 0);
  }
  return usage.cacheRead === undefined && !usage.cacheTelemetry
    ? (usage.input ?? 0) + (usage.cacheWrite ?? 0)
    : 0;
}

export function cacheCoverageFields(
  usage: Pick<UsageTokenFields, "input" | "cacheRead" | "cacheWrite">,
  unmeasured: number,
) {
  if (!unmeasured) {
    return {};
  }
  const prompt = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  return {
    cacheTelemetry: { state: "unavailable" as const },
    ...(unmeasured < prompt ? { cacheUnmeasuredInput: unmeasured } : {}),
  };
}

export function normalizeUsage(raw?: UsageLike | null): NormalizedUsage | undefined {
  if (!raw) {
    return undefined;
  }
  if (raw.usageReport?.state === "unavailable") {
    return { usageReport: { state: "unavailable" }, contextUsage: { state: "unavailable" } };
  }
  const cacheRead = normalizeTokenCount(
    raw.cacheRead ??
      raw.cache_read ??
      raw.cache_read_input_tokens ??
      raw.cached_input_tokens ??
      raw.cached ??
      raw.cached_tokens ??
      raw.input_tokens_details?.cached_tokens ??
      raw.prompt_tokens_details?.cached_tokens,
  );
  const cacheWrite = normalizeTokenCount(
    raw.cacheWrite ??
      raw.cache_write ??
      raw.cache_creation_input_tokens ??
      raw.cache_write_input_tokens ??
      raw.input_tokens_details?.cache_write_tokens ??
      raw.prompt_tokens_details?.cache_write_tokens ??
      raw.prompt_tokens_details?.cache_creation_input_tokens,
  );
  const cacheWrite1h = normalizeTokenCount(
    raw.cacheWrite1h ?? raw.cache_creation?.ephemeral_1h_input_tokens,
  );
  const cacheWrite5m = normalizeTokenCount(raw.cacheWrite5m);

  const directInput = asFiniteNumber(raw.input);
  const rawInputValue =
    raw.input ??
    raw.inputTokens ??
    raw.input_tokens ??
    raw.promptTokens ??
    raw.prompt_tokens ??
    raw.prompt_n ??
    raw.timings?.prompt_n;

  const cliCacheReadIncludedInInput =
    raw.cached_input_tokens !== undefined || raw.cached !== undefined;
  const openAiCacheReadIncludedInInput =
    raw.cached_tokens !== undefined ||
    raw.input_tokens_details?.cached_tokens !== undefined ||
    raw.prompt_tokens_details?.cached_tokens !== undefined;
  const cacheWriteIncludedInInput =
    raw.cache_write_input_tokens !== undefined ||
    raw.input_tokens_details?.cache_write_tokens !== undefined ||
    raw.prompt_tokens_details?.cache_write_tokens !== undefined ||
    raw.prompt_tokens_details?.cache_creation_input_tokens !== undefined;

  const rawInput = asFiniteNumber(rawInputValue);
  const subtractCacheRead =
    openAiCacheReadIncludedInInput || (directInput === undefined && cliCacheReadIncludedInInput);
  const normalizedInput =
    rawInput !== undefined
      ? rawInput -
        (subtractCacheRead ? (cacheRead ?? 0) : 0) -
        (directInput === undefined && cacheWriteIncludedInInput ? (cacheWrite ?? 0) : 0)
      : rawInput;
  const input = normalizeTokenCount(normalizedInput);
  const output = normalizeTokenCount(
    raw.output ??
      raw.outputTokens ??
      raw.output_tokens ??
      raw.completionTokens ??
      raw.completion_tokens ??
      raw.predicted_n ??
      raw.timings?.predicted_n,
  );
  const contextUsage = normalizeContextUsage(raw.contextUsage);
  const reasoningTokens = normalizeTokenCount(
    raw.reasoningTokens ??
      raw.reasoning_tokens ??
      raw.completion_tokens_details?.reasoning_tokens ??
      raw.output_tokens_details?.reasoning_tokens ??
      raw.output_tokens_details?.thinking_tokens,
  );
  const total = normalizeTokenCount(raw.total ?? raw.totalTokens ?? raw.total_tokens);
  const costStatus = raw.cost?.status;
  const costTotal = costStatus === "unavailable" ? undefined : asFiniteNumber(raw.cost?.total);
  const cost: NormalizedUsage["cost"] =
    costTotal !== undefined && costTotal >= 0
      ? {
          total: costTotal,
          ...(raw.cost?.totalOrigin === "provider-billed"
            ? { totalOrigin: "provider-billed" }
            : {}),
        }
      : undefined;
  if (cost?.total === 0) {
    for (const key of USAGE_COST_COMPONENTS) {
      const component = asFiniteNumber(raw.cost?.[key]);
      if (component !== undefined && component !== 0) {
        cost[key] = component;
      }
    }
  }

  if (
    [
      input,
      output,
      cacheRead,
      cacheWrite,
      cacheWrite1h,
      cacheWrite5m,
      contextUsage,
      reasoningTokens,
      total,
      cost,
    ].every((value) => value === undefined)
  ) {
    return undefined;
  }

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
    ...(cacheWrite5m !== undefined ? { cacheWrite5m } : {}),
    ...(raw.cacheTelemetry?.state === "unavailable" &&
    cacheRead !== undefined &&
    raw.cacheUnmeasuredInput !== undefined &&
    Number.isSafeInteger(raw.cacheUnmeasuredInput) &&
    raw.cacheUnmeasuredInput > 0 &&
    raw.cacheUnmeasuredInput <= (input ?? 0) + (cacheWrite ?? 0)
      ? { cacheUnmeasuredInput: raw.cacheUnmeasuredInput }
      : {}),
    ...(raw.cacheTelemetry?.state === "available" || raw.cacheTelemetry?.state === "unavailable"
      ? { cacheTelemetry: { state: raw.cacheTelemetry.state } }
      : {}),
    ...(cost ? { cost } : {}),
    ...(costStatus === "partial" || costStatus === "unavailable" ? { costStatus } : {}),
    ...(contextUsage ? { contextUsage } : {}),
    ...(raw.usageReport?.state === "available"
      ? { usageReport: { state: "available" } as const }
      : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    total,
  };
}

export function toDiagnosticUsage(usage: NormalizedUsage) {
  const input = usage.input ?? 0;
  const output = usage.output ?? 0;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  const promptTokens = input + cacheRead + cacheWrite;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    promptTokens,
    total: usage.total ?? promptTokens + output,
  };
}

export function toOpenAiChatCompletionsUsage(usage: NormalizedUsage | undefined) {
  if (usage?.usageReport?.state === "unavailable") {
    return undefined;
  }
  const input = usage?.input ?? 0;
  const output = usage?.output ?? 0;
  const cacheRead = usage?.cacheRead ?? 0;
  const promptTokens = Math.max(0, input + cacheRead);
  const completionTokens = Math.max(0, output);
  const componentTotal = promptTokens + completionTokens;
  const totalTokens = Math.max(componentTotal, asNonNegativeFiniteNumber(usage?.total) ?? 0);

  const reasoningTokens = normalizeTokenCount(usage?.reasoningTokens);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
    ...(cacheRead > 0 || (usage?.cacheRead === 0 && usage.cacheTelemetry?.state === "available")
      ? { prompt_tokens_details: { cached_tokens: cacheRead } }
      : {}),
    ...(reasoningTokens !== undefined
      ? { completion_tokens_details: { reasoning_tokens: reasoningTokens } }
      : {}),
  };
}

export function toOpenAiResponsesUsage(usage: NormalizedUsage | undefined) {
  if (usage?.usageReport?.state === "unavailable") {
    return undefined;
  }
  const input = Math.max(0, usage?.input ?? 0);
  const output = Math.max(0, usage?.output ?? 0);
  const cacheRead = Math.max(0, usage?.cacheRead ?? 0);
  const cacheWrite = Math.max(0, usage?.cacheWrite ?? 0);
  const reasoningTokens = Math.max(0, usage?.reasoningTokens ?? 0);
  const inputTokens = input + cacheRead + cacheWrite;
  const componentTotal = inputTokens + output;
  const aggregateTotal = Math.max(0, usage?.total ?? 0);

  return {
    input_tokens: inputTokens,
    input_tokens_details: {
      cached_tokens: cacheRead,
      cache_write_tokens: cacheWrite,
    },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: reasoningTokens },
    total_tokens: Math.max(componentTotal, aggregateTotal),
  };
}

export function derivePromptTokens(
  usage?: Pick<UsageTokenFields, "input" | "cacheRead" | "cacheWrite">,
): number | undefined {
  if (!usage) {
    return undefined;
  }
  const input = usage.input ?? 0;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  const sum = input + cacheRead + cacheWrite;
  return sum > 0 ? sum : undefined;
}

function derivePromptTokensFromTotal(usage?: NormalizedUsage): number | undefined {
  if (
    usage?.usageReport?.state === "available" &&
    usage.input === 0 &&
    usage.output === 0 &&
    usage.total === 0 &&
    !hasNonzeroUsage(usage)
  ) {
    return 0;
  }
  const total = asPositiveFiniteNumber(usage?.total);
  const output = asNonNegativeFiniteNumber(usage?.output);
  if (total === undefined || output === undefined) {
    return undefined;
  }
  const promptTokens = total - output;
  return promptTokens > 0 ? promptTokens : undefined;
}

export function deriveContextPromptTokens(params: {
  lastCallUsage?: NormalizedUsage;
  promptTokens?: number;
  usage?: NormalizedUsage;
}): number | undefined {
  const promptOverride = asPositiveFiniteNumber(params.promptTokens);
  if (promptOverride !== undefined) {
    return promptOverride;
  }

  for (const [index, usage] of [params.lastCallUsage, params.usage].entries()) {
    if (
      usage?.usageReport?.state === "unavailable" ||
      usage?.contextUsage?.state === "unavailable"
    ) {
      return undefined;
    }
    if (usage?.contextUsage?.state === "available") {
      return usage.contextUsage.promptTokens;
    }
    const promptTokens =
      derivePromptTokens(usage) ?? (index === 0 ? derivePromptTokensFromTotal(usage) : undefined);
    if (promptTokens !== undefined) {
      return promptTokens;
    }
  }
  return undefined;
}

export function deriveSessionTotalTokens(params: {
  lastCallUsage?: NormalizedUsage;
  usage?: NormalizedUsage;
  contextTokens?: number;
  promptTokens?: number;
}): number | undefined {
  const currentUsage = params.lastCallUsage ?? params.usage;
  const promptTokens = deriveContextPromptTokens(params);
  const tokens =
    currentUsage?.contextUsage?.state === "available"
      ? currentUsage.contextUsage.totalTokens
      : promptTokens === undefined
        ? undefined
        : promptTokens + (currentUsage?.output ?? 0);
  return currentUsage?.usageReport?.state === "available" ||
    currentUsage?.contextUsage?.state === "available"
    ? asNonNegativeFiniteNumber(tokens)
    : asPositiveFiniteNumber(tokens);
}
