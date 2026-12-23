import {
  estimateStringChars,
  estimateTokensFromChars,
} from "@openclaw/normalization-core/cjk-chars";
import { asNonNegativeFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isTranscriptArtifactProvider } from "../../packages/agent-core/src/harness/session/transcript-model.js";
import {
  deriveSessionTotalTokens,
  hasNonzeroUsage,
  normalizeUsage,
  type ContextUsage,
  type UsageLike,
  unmeasuredCacheInput,
} from "../agents/usage.js";

export type SessionTranscriptUsageSnapshot = {
  modelProvider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheUnmeasuredInput?: number;
  contextUsage?: ContextUsage;
  usageReport?: UsageLike["usageReport"];
  totalTokens?: number;
  totalTokensFresh?: boolean;
  costUsd?: number;
  /** Some usage has no known price, so no total is reported. */
  costPartial?: true;
};

type TranscriptUsageSource = "sqlite" | "artifact";

function extractTranscriptUsageSnapshot(
  message: unknown,
  source: TranscriptUsageSource,
): SessionTranscriptUsageSnapshot | null {
  if (!isRecord(message)) {
    return null;
  }
  const record = message;
  if (source === "artifact" && typeof record.role === "string" && record.role !== "assistant") {
    return null;
  }
  const usageRaw = isRecord(record.usage)
    ? (record.usage as UsageLike & {
        cost?: { total?: unknown; totalOrigin?: unknown; status?: unknown };
        costUsd?: unknown;
      })
    : undefined;
  const usage = normalizeUsage(usageRaw);
  const normalizedUsage = usage ?? {};
  const gap = unmeasuredCacheInput(normalizedUsage);
  const api =
    source === "artifact" && typeof record.api === "string" ? record.api.trim() : record.api;
  const legacyCliUsage = api === "cli" && usageRaw && usageRaw.contextUsage === undefined;
  const totalTokens = legacyCliUsage
    ? undefined
    : deriveSessionTotalTokens({ lastCallUsage: usage });
  const modelProvider = typeof record.provider === "string" ? record.provider.trim() : undefined;
  const model = typeof record.model === "string" ? record.model.trim() : undefined;
  const costUsd =
    usage?.usageReport?.state === "unavailable"
      ? undefined
      : source === "artifact"
        ? asNonNegativeFiniteNumber(usageRaw?.cost?.total)
        : typeof usageRaw?.cost?.total === "number" && Number.isFinite(usageRaw.cost.total)
          ? usageRaw.cost.total
          : usageRaw?.costUsd;
  const costPartial =
    usageRaw?.cost?.totalOrigin === "unpriced" ||
    usageRaw?.cost?.status === "partial" ||
    usageRaw?.cost?.status === "unavailable";
  const hasMeaningfulUsage =
    hasNonzeroUsage(usage) ||
    typeof totalTokens === "number" ||
    (typeof costUsd === "number" &&
      Number.isFinite(costUsd) &&
      (source === "artifact" || costUsd > 0));
  const isTranscriptArtifact = isTranscriptArtifactProvider(modelProvider);
  if (!hasMeaningfulUsage && !modelProvider && !model) {
    return null;
  }
  if (isTranscriptArtifact && !hasMeaningfulUsage) {
    return null;
  }
  return {
    ...(usage?.usageReport ? { usageReport: usage.usageReport } : {}),
    ...(!isTranscriptArtifact && modelProvider ? { modelProvider } : {}),
    ...(!isTranscriptArtifact && model ? { model } : {}),
    ...(typeof normalizedUsage.input === "number" ? { inputTokens: normalizedUsage.input } : {}),
    ...(typeof normalizedUsage.output === "number" ? { outputTokens: normalizedUsage.output } : {}),
    ...(typeof normalizedUsage.cacheRead === "number"
      ? { cacheRead: normalizedUsage.cacheRead }
      : {}),
    ...(typeof normalizedUsage.cacheWrite === "number"
      ? { cacheWrite: normalizedUsage.cacheWrite }
      : {}),
    ...(gap ? { cacheUnmeasuredInput: gap } : {}),
    ...(legacyCliUsage
      ? { contextUsage: { state: "unavailable" } as const }
      : normalizedUsage.contextUsage
        ? { contextUsage: normalizedUsage.contextUsage }
        : {}),
    ...(typeof totalTokens === "number" ? { totalTokens, totalTokensFresh: true } : {}),
    ...(costPartial
      ? { costPartial }
      : typeof costUsd === "number" && Number.isFinite(costUsd)
        ? { costUsd }
        : {}),
  };
}

function estimateTranscriptMessageChars(message: unknown): number {
  if (!isRecord(message)) {
    return 0;
  }
  const content = message.content;
  if (typeof content === "string") {
    return content.trim() ? estimateStringChars(content.trim()) : 0;
  }
  if (!Array.isArray(content)) {
    return 0;
  }
  return content.reduce<number>((total, part) => {
    if (!isRecord(part)) {
      return total;
    }
    const { text, type } = part;
    if (
      typeof text !== "string" ||
      (typeof type === "string" &&
        type !== "text" &&
        type !== "output_text" &&
        type !== "input_text")
    ) {
      return total;
    }
    const normalized = text.trim();
    return normalized ? total + estimateStringChars(normalized) : total;
  }, 0);
}

export function createSessionTranscriptUsageAccumulator(source: TranscriptUsageSource = "sqlite") {
  const aggregate: SessionTranscriptUsageSnapshot = {};
  let sawUsage = false;
  const summedFields = [
    "inputTokens",
    "outputTokens",
    "cacheRead",
    "cacheWrite",
    "cacheUnmeasuredInput",
    "costUsd",
  ] as const;
  const totals: Pick<SessionTranscriptUsageSnapshot, (typeof summedFields)[number]> = {};
  let estimatedTranscriptChars = 0;
  let sawEstimateModelIdentity = false;
  const add = (message: unknown): void => {
    if (source === "artifact" && isRecord(message)) {
      const provider = typeof message.provider === "string" ? message.provider.trim() : undefined;
      const model = typeof message.model === "string" ? message.model.trim() : undefined;
      if (
        (message.role === "user" || message.role === "assistant") &&
        !(message.role === "assistant" && provider === "openclaw" && model === "delivery-mirror")
      ) {
        const estimatedChars = estimateTranscriptMessageChars(message);
        estimatedTranscriptChars += estimatedChars;
        sawEstimateModelIdentity ||=
          message.role === "assistant" && estimatedChars > 0 && Boolean(provider || model);
      }
    }
    const snapshot = extractTranscriptUsageSnapshot(message, source);
    if (!snapshot) {
      return;
    }
    sawUsage = true;
    if (aggregate.usageReport?.state !== "unavailable" && snapshot.usageReport) {
      aggregate.usageReport = snapshot.usageReport;
    }
    if (snapshot.costPartial) {
      aggregate.costPartial = true;
    }
    if (snapshot.modelProvider) {
      aggregate.modelProvider = snapshot.modelProvider;
    }
    if (snapshot.model) {
      aggregate.model = snapshot.model;
    }
    for (const field of summedFields) {
      const value = snapshot[field];
      if (typeof value === "number") {
        totals[field] = (totals[field] ?? 0) + value;
      }
    }
    if (snapshot.contextUsage) {
      aggregate.contextUsage = snapshot.contextUsage;
    } else if (typeof snapshot.totalTokens === "number") {
      delete aggregate.contextUsage;
    }
    if (snapshot.contextUsage?.state === "unavailable") {
      delete aggregate.totalTokens;
      delete aggregate.totalTokensFresh;
    } else if (typeof snapshot.totalTokens === "number") {
      aggregate.totalTokens = snapshot.totalTokens;
      aggregate.totalTokensFresh = true;
    }
  };
  const finish = (): SessionTranscriptUsageSnapshot | null => {
    if (!sawUsage) {
      return null;
    }
    for (const field of summedFields) {
      const value = totals[field];
      if (typeof value === "number") {
        aggregate[field] = value;
      }
    }
    if (aggregate.costPartial) {
      delete aggregate.costUsd;
    }
    if (
      source === "artifact" &&
      typeof aggregate.totalTokens !== "number" &&
      aggregate.contextUsage?.state !== "unavailable" &&
      estimatedTranscriptChars > 0 &&
      sawEstimateModelIdentity
    ) {
      const estimatedTotalTokens = estimateTokensFromChars(estimatedTranscriptChars);
      if (estimatedTotalTokens > 0) {
        aggregate.totalTokens = estimatedTotalTokens;
        aggregate.totalTokensFresh = true;
      }
    }
    return aggregate;
  };
  return { add, finish };
}

export function aggregateSessionTranscriptUsage(
  messages: unknown[],
  source: TranscriptUsageSource = "sqlite",
): SessionTranscriptUsageSnapshot | null {
  const usage = createSessionTranscriptUsageAccumulator(source);
  for (const message of messages) {
    usage.add(message);
  }
  return usage.finish();
}
