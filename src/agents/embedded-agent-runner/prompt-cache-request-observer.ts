import type { AssistantMessage } from "../../llm/types.js";
import type { StreamFn } from "../runtime/index.js";
import type { NormalizedUsage } from "../usage.js";
import {
  beginPromptCacheObservation,
  collectPromptCacheTools,
  completePromptCacheObservation,
  type PromptCacheChange,
} from "./prompt-cache-observability.js";
import {
  checkpointSummaryRequest,
  preparePromptCacheHistory,
  type ProviderPromptState,
} from "./provider-prompt-state.js";
import type { SystemPromptSeriesStatus } from "./session-prompt-state.js";

type PromptCacheObservationStart = ReturnType<typeof beginPromptCacheObservation> & {
  requestIndex: number;
  messageCount: number;
  systemPromptSeries?: SystemPromptSeriesStatus;
};
type PromptCacheSnapshot = PromptCacheObservationStart["snapshot"];

export type MeasuredRequestContext = {
  requestIndex: number;
  messageCount: number;
  contextTokens: number;
  responseId?: string;
  turnId?: string;
};

export type PromptCacheRequestObservation = {
  requestIndex: number;
  messageCount: number;
  broke: boolean;
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  previousCacheRead?: number;
  previousCacheWrite?: number;
  previousReusable?: number;
  requestGapMs?: number;
  providerPrefix?: string;
  systemPromptSeries?: SystemPromptSeriesStatus;
  dropCause?: string;
  toolResultClearing?: {
    clearedToolUses: number;
    clearedInputTokens: number;
    estimatedResavedTokens?: number;
    cacheWriteCostUsd?: number;
    estimatedResavedCostUsd?: number;
  };
  promptTokens?: number;
  responseId?: string;
  changes: PromptCacheChange[] | null;
  requests?: {
    previous?: NonNullable<ProviderPromptState["lastAttempt"]>["wire"];
    current?: NonNullable<ProviderPromptState["lastAttempt"]>["wire"];
  };
};

function describeNewClearing(request: PromptCacheObservationStart, usage?: NormalizedUsage) {
  const current = usage?.toolResultClearing;
  if (!current || !current.clearedToolUses) {
    return undefined;
  }
  const before = request.previousClearing;
  const reset =
    before &&
    (current.clearedToolUses < before.clearedToolUses ||
      current.clearedInputTokens < before.clearedInputTokens);
  const clearedToolUses = current.clearedToolUses - (reset ? 0 : (before?.clearedToolUses ?? 0));
  if (!clearedToolUses) {
    return undefined;
  }
  const clearedInputTokens =
    current.clearedInputTokens - (reset ? 0 : (before?.clearedInputTokens ?? 0));
  const { cacheRead, cacheWrite, cost } = usage;
  const estimatedResavedTokens =
    !reset &&
    request.reusableBeforeEdit != null &&
    usage.cacheTelemetry?.state !== "unavailable" &&
    cacheRead !== undefined &&
    cacheWrite !== undefined
      ? Math.min(
          cacheWrite,
          Math.max(0, request.reusableBeforeEdit - cacheRead - clearedInputTokens),
        )
      : undefined;
  return {
    clearedToolUses,
    clearedInputTokens,
    estimatedResavedTokens,
    cacheWriteCostUsd: cacheWrite === 0 ? 0 : cost?.cacheWrite,
    estimatedResavedCostUsd:
      estimatedResavedTokens === 0
        ? 0
        : estimatedResavedTokens !== undefined && cacheWrite && cost?.cacheWrite !== undefined
          ? (cost.cacheWrite * estimatedResavedTokens) / cacheWrite
          : undefined,
  };
}

export function shouldWarnPromptCacheDrop(observation: PromptCacheRequestObservation): boolean {
  return (
    !observation.dropCause?.startsWith("unattributed:") ||
    (observation.cacheRead === 0 &&
      observation.previousCacheRead === 0 &&
      (observation.previousCacheWrite ?? 0) > 0)
  );
}

export function createPromptCacheRequestObserver(
  params: Omit<
    Parameters<typeof beginPromptCacheObservation>[0],
    "provider" | "modelId" | "modelApi" | "systemPrompt" | "tools" | "messages"
  > & {
    getSystemPromptSeries?: () => SystemPromptSeriesStatus | undefined;
    prepareHistoryPressure?: boolean;
  },
  onObservation: (
    observation: PromptCacheRequestObservation,
    snapshot: PromptCacheSnapshot,
  ) => void,
  onRequest?: (request: PromptCacheObservationStart) => void,
) {
  let requestIndex = 0;
  let request: PromptCacheObservationStart | undefined;
  let observation: PromptCacheRequestObservation | undefined;
  let contextUsage: MeasuredRequestContext | undefined;
  return {
    onModelRequest: async (
      model: Pick<Parameters<StreamFn>[0], "provider" | "id" | "api">,
      context: Pick<Parameters<StreamFn>[1], "systemPrompt" | "tools" | "messages">,
      signal?: AbortSignal,
    ) => {
      const summary = checkpointSummaryRequest.getStore();
      const last = context.messages.at(-1);
      const history =
        summary && last?.role === "user" && last.cacheCheckpoint === false
          ? context.messages.slice(0, -1)
          : context.messages;
      await preparePromptCacheHistory(history, signal, params.prepareHistoryPressure);
      if (request) {
        completePromptCacheObservation(params);
      }
      requestIndex += 1;
      request = {
        ...beginPromptCacheObservation({
          ...params,
          provider: model.provider,
          modelId: model.id,
          modelApi: model.api,
          systemPrompt: context.systemPrompt ?? "",
          tools: collectPromptCacheTools(context.tools ?? []),
          messages: history,
        }),
        requestIndex,
        messageCount: context.messages.length,
        systemPromptSeries: params.getSystemPromptSeries?.(),
      };
      onRequest?.(request);
      return request;
    },
    onModelUsage: (
      usage: NormalizedUsage | undefined,
      providerPrompt?: ProviderPromptState["lastAttempt"],
      identity?: Pick<AssistantMessage, "responseId" | "turnId">,
    ) => {
      if (!request) {
        return;
      }
      const cacheBreak = completePromptCacheObservation({ ...params, usage, providerPrompt });
      const toolResultClearing = describeNewClearing(request, usage);
      const providerPrefix = cacheBreak?.providerPrefix;
      const dropCause = !cacheBreak
        ? undefined
        : cacheBreak.changes?.some(({ code }) => code === "compaction")
          ? "compaction"
          : toolResultClearing
            ? "server-tool-result-clearing"
            : cacheBreak.changes?.length
              ? "tracked-input-change"
              : !providerPrefix || providerPrefix === "unavailable"
                ? "unattributed:provider-prompt-unavailable"
                : providerPrefix === "prefix-match"
                  ? "provider-cache-reuse-lost:unchanged-prefix"
                  : providerPrefix.startsWith("continuation:")
                    ? "unattributed:continuation-wire-input"
                    : providerPrefix.startsWith("unverified-after:")
                      ? "unattributed:bounded-prefix"
                      : `provider-input-change:${providerPrefix}`;
      const hasCacheTelemetry = usage?.cacheTelemetry?.state !== "unavailable";
      contextUsage =
        usage?.contextUsage?.state === "available"
          ? {
              requestIndex: request.requestIndex,
              messageCount: request.messageCount,
              contextTokens: usage.contextUsage.totalTokens,
              responseId: identity?.responseId?.trim() || undefined,
              turnId: identity?.turnId?.trim() || undefined,
            }
          : undefined;
      observation = {
        requestIndex: request.requestIndex,
        messageCount: request.messageCount,
        broke: Boolean(cacheBreak),
        previousCacheRead: request.previousCacheRead ?? undefined,
        previousCacheWrite: request.previousCacheWrite || undefined,
        previousReusable: cacheBreak?.previousReusable,
        requestGapMs: request.requestGapMs,
        providerPrefix,
        systemPromptSeries: request.systemPromptSeries,
        dropCause,
        ...(toolResultClearing ? { toolResultClearing } : {}),
        requests: cacheBreak?.requests,
        promptTokens:
          usage?.contextUsage?.state === "available" ? usage.contextUsage.promptTokens : undefined,
        responseId: identity?.responseId,
        input: usage?.input,
        cacheRead: hasCacheTelemetry ? usage?.cacheRead : undefined,
        cacheWrite: hasCacheTelemetry ? usage?.cacheWrite : undefined,
        changes: cacheBreak?.changes ?? request.changes,
      };
      const { snapshot } = request;
      request = undefined;
      onObservation(observation, snapshot);
    },
    getObservation: () => observation,
    getContextUsage: () => contextUsage,
  };
}
