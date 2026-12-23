import { parseDateFirstTimestampMs } from "@openclaw/normalization-core/number-coercion";
import type { AssistantHistoryMessage } from "../../../llm/types.js";
import { isOpenClawAutomationResultMessage } from "../../../shared/transcript-only-openclaw-assistant.js";
import type { AgentMessage } from "../../runtime/index.js";
import { hasNonzeroUsage, normalizeUsage, type NormalizedUsage } from "../../usage.js";
import type { PromptCacheChange } from "../prompt-cache-observability.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

export function buildContextEnginePromptCacheInfo(params: {
  retention?: "none" | "short" | "long";
  lastCallUsage?: NormalizedUsage;
  observation?:
    | {
        broke: boolean;
        previousCacheRead?: number;
        cacheRead?: number;
        changes?: PromptCacheChange[] | null;
      }
    | undefined;
  lastCacheTouchAt?: number | null;
  expiresAt?: number;
}): EmbeddedRunAttemptResult["promptCache"] {
  const promptCache: NonNullable<EmbeddedRunAttemptResult["promptCache"]> = {};
  if (params.retention) {
    promptCache.retention = params.retention;
  }
  if (params.lastCallUsage) {
    promptCache.lastCallUsage = { ...params.lastCallUsage };
  }
  if (params.observation) {
    promptCache.observation = {
      broke: params.observation.broke,
      ...(typeof params.observation.previousCacheRead === "number"
        ? { previousCacheRead: params.observation.previousCacheRead }
        : {}),
      ...(typeof params.observation.cacheRead === "number"
        ? { cacheRead: params.observation.cacheRead }
        : {}),
      ...(params.observation.changes && params.observation.changes.length > 0
        ? {
            changes: params.observation.changes.map((change) => ({
              code: change.code,
              detail: change.detail,
            })),
          }
        : {}),
    };
  }
  if (typeof params.lastCacheTouchAt === "number" && Number.isFinite(params.lastCacheTouchAt)) {
    promptCache.lastCacheTouchAt = params.lastCacheTouchAt;
  }
  if (params.expiresAt !== undefined) {
    promptCache.expiresAt = params.expiresAt;
  }
  return Object.keys(promptCache).length > 0 ? promptCache : undefined;
}

export function findCurrentAttemptAssistantMessage(params: {
  messagesSnapshot: AgentMessage[];
  prePromptMessageCount: number;
}): AssistantHistoryMessage | undefined {
  const firstAttemptIndex = Math.max(0, params.prePromptMessageCount);
  return params.messagesSnapshot.findLast(
    (message, index): message is AssistantHistoryMessage =>
      index >= firstAttemptIndex && message?.role === "assistant",
  );
}

function findLatestCurrentAttemptUsageSnapshot(params: {
  messagesSnapshot: AgentMessage[];
  prePromptMessageCount: number;
}): { assistant: AssistantHistoryMessage; usage: NormalizedUsage } | undefined {
  const firstAttemptIndex = Math.max(0, params.prePromptMessageCount);
  for (let i = params.messagesSnapshot.length - 1; i >= firstAttemptIndex; i--) {
    const message = params.messagesSnapshot[i];
    if (message?.role !== "assistant" || isOpenClawAutomationResultMessage(message)) {
      continue;
    }
    const usage = normalizeUsage(message.usage);
    if (hasNonzeroUsage(usage)) {
      return { assistant: message, usage };
    }
  }
  return undefined;
}

export function findLatestUncompactedAttemptUsageSnapshot(params: {
  messagesSnapshot: AgentMessage[];
  prePromptMessageCount: number;
  compactionOccurred: boolean;
}): { assistant: AssistantHistoryMessage; usage: NormalizedUsage } | undefined {
  return params.compactionOccurred ? undefined : findLatestCurrentAttemptUsageSnapshot(params);
}

export function resolvePromptCacheTouchTimestamp(params: {
  lastCallUsage?: NormalizedUsage;
  assistantTimestamp?: unknown;
  fallbackLastCacheTouchAt?: number | null;
}): number | null {
  const hasCacheUsage =
    typeof params.lastCallUsage?.cacheRead === "number" ||
    typeof params.lastCallUsage?.cacheWrite === "number";
  return (
    (hasCacheUsage ? parseDateFirstTimestampMs(params.assistantTimestamp) : undefined) ??
    params.fallbackLastCacheTouchAt ??
    null
  );
}

export function buildLoopPromptCacheInfo(params: {
  messagesSnapshot: AgentMessage[];
  prePromptMessageCount: number;
  retention?: "none" | "short" | "long";
  fallbackLastCacheTouchAt?: number | null;
}): EmbeddedRunAttemptResult["promptCache"] {
  const latestUsageSnapshot = findLatestCurrentAttemptUsageSnapshot(params);
  const lastCallUsage = latestUsageSnapshot?.usage;

  return buildContextEnginePromptCacheInfo({
    retention: params.retention,
    lastCallUsage,
    lastCacheTouchAt: resolvePromptCacheTouchTimestamp({
      lastCallUsage,
      assistantTimestamp: latestUsageSnapshot?.assistant.timestamp,
      fallbackLastCacheTouchAt: params.fallbackLastCacheTouchAt,
    }),
  });
}
