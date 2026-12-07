import type { Model } from "@openclaw/llm-core";
import {
  CHARS_PER_TOKEN_ESTIMATE,
  estimateStringTokenPressure,
} from "@openclaw/normalization-core/cjk-chars";
import { resolveCompactionReplayPressureWithImages } from "../../../../packages/ai/src/transports/provider-compaction-replay.js";
import type { SessionContextBudgetStatus } from "../../../config/sessions.js";
import { resolveEffectiveCompactionReserveTokens } from "../../agent-compaction-constants.js";
import type { ContextPressure } from "../../context-pressure.js";
import type { AgentMessage, StreamFn } from "../../runtime/index.js";
import { calculateContextTokens, IMAGE_BLOCK_TOKENS } from "../../runtime/index.js";
import {
  SAFETY_MARGIN,
  createFreshLlmBoundaryTokenEstimator,
  estimateJsonPayloadTokenPressure,
  estimateRenderedPromptTokens,
  estimateToolSchemaTokens,
  type FixedRequestTokenPressure,
} from "../../sessions/context-token-pressure.js";
import type { MeasuredRequestContext } from "../prompt-cache-request-observer.js";
import { estimateToolResultReductionPotential } from "../tool-result-truncation.js";
import type { PreemptiveCompactionRoute } from "./preemptive-compaction.types.js";
import { requestImagePressure } from "./request-image-pressure.js";

export const PREEMPTIVE_OVERFLOW_ERROR_TEXT =
  "Context overflow: prompt too large for the model (precheck).";

/** Local control flow for soft pressure; never a provider or overflow failure. */
export const CONTEXT_MAINTENANCE_SIGNAL_TEXT =
  "Context maintenance scheduled before the next model request.";

export function contextPressureSignal(pressure: ContextPressure): Error {
  return new Error(
    pressure === "overflow" ? PREEMPTIVE_OVERFLOW_ERROR_TEXT : CONTEXT_MAINTENANCE_SIGNAL_TEXT,
  );
}

const TRUNCATION_ROUTE_BUFFER_TOKENS = 512;

type CompactionPressureDecision = {
  route: PreemptiveCompactionRoute;
  shouldCompact: boolean;
  estimatedPromptTokens: number;
  pressureSource?: string;
  promptBudgetBeforeReserve: number;
  overflowTokens: number;
  toolResultReducibleChars: number;
  effectiveReserveTokens: number;
};

/** Diagnostic maximum plus the independently selected outgoing checkpoint's budget. */
export type PreemptiveCompactionDecision = CompactionPressureDecision & {
  compactionReplay?: CompactionPressureDecision;
};

export type CompactionReplayPressureContext = {
  model: Model;
  sessionId?: string;
  enabled?: boolean;
};

/** Token pressure reported by the rendered provider-boundary prompt when available. */
export type LlmBoundaryTokenPressure = {
  estimatedPromptTokens: number;
  source: string;
  renderedChars?: number;
};

type TranscriptBoundaryTokenPressure = {
  estimatedPromptTokens: number;
  source: string;
  messages: AgentMessage[];
  hasCompactionReplay: boolean;
};

function isProviderContextUsageBarrier(message: AgentMessage): boolean {
  if (message.role !== "assistant" || !message.usage) {
    return false;
  }
  // Zero unavailable and legacy CLI records describe a newer context without
  // provider provenance; scanning past them can undercount the active transcript.
  return (
    (message.api === "cli" && message.usage.contextUsage === undefined) ||
    (message.usage.contextUsage?.state === "unavailable" &&
      calculateContextTokens(message.usage) === 0)
  );
}

function resolveProviderContextBoundary(
  messages: AgentMessage[],
): { index: number; totalTokens: number; unmeasured: AgentMessage[] } | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message && isProviderContextUsageBarrier(message)) {
      return undefined;
    }
    const contextUsage = message?.role === "assistant" ? message.usage?.contextUsage : undefined;
    if (
      message?.role === "assistant" &&
      contextUsage?.state === "available" &&
      Number.isFinite(contextUsage.totalTokens) &&
      contextUsage.totalTokens > 0
    ) {
      // Async tool results persisted between this response's fragments and its usage
      // record were not in its request; they are new input like later messages.
      const unmeasured: AgentMessage[] = [];
      const pending: AgentMessage[] = [];
      for (let earlier = index - 1; message.responseId && earlier >= 0; earlier -= 1) {
        const prior = messages[earlier];
        if (prior?.role === "toolResult") {
          pending.push(prior);
        } else if (prior?.role === "assistant" && prior.responseId === message.responseId) {
          unmeasured.push(...pending.splice(0));
        } else {
          break;
        }
      }
      return { index, totalTokens: Math.ceil(contextUsage.totalTokens), unmeasured };
    }
  }
  return undefined;
}

export function estimateToolSchemaTokenPressure(
  tools: Parameters<typeof estimateToolSchemaTokens>[0],
): number {
  return Math.ceil(estimateToolSchemaTokens(tools) * SAFETY_MARGIN);
}

function estimateTranscriptBoundaryTokenPressure(
  params: Parameters<typeof estimateLlmBoundaryTokenPressure>[0],
  imagePressure = requestImagePressure(params.replay?.model),
): TranscriptBoundaryTokenPressure {
  const replay = params.replay
    ? resolveCompactionReplayPressureWithImages(
        params.messages,
        params.replay.model,
        params.replay,
        {
          text: estimateStringTokenPressure,
          image: () => IMAGE_BLOCK_TOKENS,
          json: estimateJsonPayloadTokenPressure,
          toolResult: estimateStringTokenPressure,
        },
        imagePressure.image,
      )
    : undefined;
  // Resolve the outgoing replay first: a fresh full-history estimate would be discarded.
  const boundaryPressure = !replay
    ? normalizeLlmBoundaryTokenPressure(
        typeof params.llmBoundaryTokenPressure === "function"
          ? params.llmBoundaryTokenPressure()
          : params.llmBoundaryTokenPressure,
      )
    : undefined;
  if (boundaryPressure) {
    return { ...boundaryPressure, messages: params.messages, hasCompactionReplay: false };
  }
  const messages = replay?.messages ?? params.messages;
  const boundary = resolveProviderContextBoundary(messages);
  const measuredTokens = boundary?.totalTokens;
  // The provider total owns transcript items through its assistant record. It has
  // no system-prompt provenance, so the current rendered prompt stays local too.
  const messagesForPressure = boundary
    ? [...boundary.unmeasured, ...messages.slice(boundary.index + 1)]
    : messages;
  const locallyEstimatedTokens = messagesForPressure.reduce(
    (sum, message) => sum + imagePressure.message(message),
    estimateRenderedPromptTokens(params) + (boundary ? 0 : (replay?.prefixTokens ?? 0)),
  );
  const toolSchemaTokens = Math.max(
    0,
    params.toolSchemaTokens ??
      (replay && params.requestContext
        ? Math.ceil(
            (params.fixedTokenPressure?.toolTokens ??
              estimateToolSchemaTokens(params.requestContext.tools)) * SAFETY_MARGIN,
          )
        : 0),
  );
  return {
    estimatedPromptTokens:
      (measuredTokens ?? 0) +
      Math.ceil(locallyEstimatedTokens * SAFETY_MARGIN) +
      // A saved replay prefix does not bind today's tool definitions. Reserve
      // their current size even when covered conversation usage is measured.
      (boundary && !replay ? 0 : toolSchemaTokens),
    source:
      measuredTokens !== undefined
        ? "provider_context_usage"
        : replay
          ? "provider_compaction_estimate"
          : "transcript_estimate",
    messages,
    hasCompactionReplay: Boolean(replay),
  };
}

export function estimateLlmBoundaryTokenPressure(params: {
  messages: AgentMessage[];
  llmBoundaryTokenPressure?: LlmBoundaryTokenPressure | (() => LlmBoundaryTokenPressure);
  systemPrompt?: string;
  prompt: string;
  replay?: CompactionReplayPressureContext;
  toolSchemaTokens?: number;
  requestContext?: Parameters<StreamFn>[1];
  fixedTokenPressure?: FixedRequestTokenPressure;
}): number {
  return estimateTranscriptBoundaryTokenPressure(params).estimatedPromptTokens;
}

/** Estimates only the rendered prompt/system portion when history has already been accounted for. */
export function estimateRenderedLlmBoundaryTokenPressure(params: {
  systemPrompt?: string;
  prompt: string;
  fixedTokenPressure?: FixedRequestTokenPressure;
}): number {
  return Math.max(0, Math.ceil(estimateRenderedPromptTokens(params) * SAFETY_MARGIN));
}

function normalizeLlmBoundaryTokenPressure(
  pressure: LlmBoundaryTokenPressure | undefined,
): LlmBoundaryTokenPressure | undefined {
  if (!pressure || !Number.isFinite(pressure.estimatedPromptTokens)) {
    return undefined;
  }
  const estimatedPromptTokens = Math.max(0, Math.ceil(pressure.estimatedPromptTokens));
  return {
    estimatedPromptTokens,
    source: pressure.source.trim() || "rendered_llm_boundary",
  };
}

/**
 * Decides whether a run should compact before submitting the prompt, and
 * whether reducible tool results can avoid or follow compaction. Rendered LLM
 * boundary pressure wins over local transcript estimates when supplied.
 */
export function shouldPreemptivelyCompactBeforePrompt(params: {
  messages: AgentMessage[];
  unwindowedMessages?: AgentMessage[];
  systemPrompt?: string;
  prompt: string;
  contextTokenBudget: number;
  reserveTokens: number;
  toolResultMaxChars?: number;
  estimateRecoverableToolResultChars?: () => number;
  toolSchemaTokens?: number;
  llmBoundaryTokenPressure?: LlmBoundaryTokenPressure | (() => LlmBoundaryTokenPressure);
  replay?: CompactionReplayPressureContext;
  requestContext?: Parameters<StreamFn>[1];
  fixedTokenPressure?: FixedRequestTokenPressure;
}): PreemptiveCompactionDecision {
  const imagePressure = requestImagePressure(params.replay?.model);
  const transcriptTokenPressure = estimateTranscriptBoundaryTokenPressure(params, imagePressure);
  const outgoingDecision = resolveCompactionPressureDecision(transcriptTokenPressure, params);
  let diagnosticDecision = outgoingDecision;
  if (params.unwindowedMessages && params.unwindowedMessages !== params.messages) {
    const unwindowedTokenPressure = estimateTranscriptBoundaryTokenPressure(
      {
        ...params,
        messages: params.unwindowedMessages,
        replay: undefined,
        llmBoundaryTokenPressure: undefined,
      },
      imagePressure,
    );
    // Unwindowed history is diagnostic: neither its checkpoints nor its larger
    // raw estimate may authorize recovery of a different outgoing window.
    if (unwindowedTokenPressure.estimatedPromptTokens > outgoingDecision.estimatedPromptTokens) {
      diagnosticDecision = resolveCompactionPressureDecision(
        {
          ...unwindowedTokenPressure,
          source: `unwindowed_${unwindowedTokenPressure.source}`,
        },
        params,
      );
    }
  }
  return {
    ...diagnosticDecision,
    ...(transcriptTokenPressure.hasCompactionReplay ? { compactionReplay: outgoingDecision } : {}),
  };
}

/**
 * A run's first request has no in-run predecessor. When it keeps the session's previous
 * request prefix (system prompt, tools, history) under a pinned prompt series, the newest
 * persisted measured response on the same model already counted that prefix; later prompt
 * updates are appended messages. Accepted edge: if that previous request failed, the anchor
 * is an older measurement whose request may have differed from it.
 */
export function resolvePersistedRequestAnchor(
  messages: AgentMessage[],
  model: Pick<Model, "provider" | "id" | "api">,
): MeasuredRequestContext | undefined {
  const boundary = resolveProviderContextBoundary(messages);
  const measured = boundary ? messages[boundary.index] : undefined;
  if (
    !boundary ||
    measured?.role !== "assistant" ||
    measured.provider !== model.provider ||
    measured.model !== model.id ||
    measured.api !== model.api
  ) {
    return undefined;
  }
  // Async results persisted between the response's fragments were not in its request.
  const firstUnmeasured = boundary.unmeasured.at(-1);
  return {
    requestIndex: 0,
    messageCount: firstUnmeasured ? messages.indexOf(firstUnmeasured) : boundary.index + 1,
    contextTokens: boundary.totalTokens,
    responseId: measured.responseId?.trim() || undefined,
    turnId: measured.turnId?.trim() || undefined,
  };
}

/** Price a request only after its caller has matched the measured predecessor. */
export function estimateProjectedRequestTokenPressure(params: {
  context: Parameters<StreamFn>[1];
  model?: Model;
  previousRequest?: MeasuredRequestContext;
  fixedTokenPressure?: FixedRequestTokenPressure;
}): LlmBoundaryTokenPressure {
  const { context, previousRequest } = params;
  const anchor = previousRequest && previousRequest.contextTokens > 0 ? previousRequest : undefined;
  const messages = context.messages;
  // Measured completion occupancy includes opaque reasoning. Its async fragments
  // share either identity; unrelated synthetic assistants remain fresh content.
  const appended = anchor
    ? messages
        .slice(anchor.messageCount)
        .filter(
          (message) =>
            message.role !== "assistant" ||
            !(
              (anchor.responseId && message.responseId?.trim() === anchor.responseId) ||
              (anchor.turnId && message.turnId?.trim() === anchor.turnId)
            ),
        )
    : messages;
  // The anchor is measured; only content appended after it carries the estimator margin.
  // A request with no measurement yet keeps nominal occupancy for hard admission.
  const estimate = createFreshLlmBoundaryTokenEstimator({
    ...(anchor
      ? {}
      : {
          ...context,
          retainCompletionUsage: true,
          fixedTokenPressure: params.fixedTokenPressure,
          safetyMargin: 1,
        }),
    estimateMessage: requestImagePressure(params.model).message,
  });
  return {
    estimatedPromptTokens:
      (anchor?.contextTokens ?? 0) + estimate({ messages: appended, prompt: "" }),
    source: anchor ? "provider_context_usage" : "transcript_estimate",
  };
}

/** Price the projected foreground request; persisted usage alone cannot bind its prefix. */
export function resolveProjectedRequestPressure(params: {
  context: Parameters<StreamFn>[1];
  previousRequest?: MeasuredRequestContext;
  fixedTokenPressure?: FixedRequestTokenPressure;
  contextTokenBudget: number;
  reserveTokens: number;
  toolResultMaxChars?: number;
  estimateRecoverableToolResultChars?: () => number;
  replay?: CompactionReplayPressureContext;
}) {
  const { context, previousRequest } = params;
  const anchor = previousRequest && previousRequest.contextTokens > 0 ? previousRequest : undefined;
  const precheck = shouldPreemptivelyCompactBeforePrompt({
    ...params,
    messages: context.messages,
    requestContext: context,
    systemPrompt: context.systemPrompt,
    prompt: "",
    // A current-run anchor already includes any provider-owned compaction prefix.
    replay: anchor ? undefined : params.replay,
    llmBoundaryTokenPressure: () =>
      estimateProjectedRequestTokenPressure({ ...params, model: params.replay?.model }),
  });
  return precheck.compactionReplay ?? precheck;
}

function resolveCompactionPressureDecision(
  pressure: Pick<TranscriptBoundaryTokenPressure, "messages" | "estimatedPromptTokens"> & {
    source: string;
  },
  params: {
    contextTokenBudget: number;
    reserveTokens: number;
    toolResultMaxChars?: number;
    estimateRecoverableToolResultChars?: () => number;
  },
): CompactionPressureDecision {
  const { estimatedPromptTokens } = pressure;
  const contextTokenBudget = Math.max(1, Math.floor(params.contextTokenBudget));
  const effectiveReserveTokens = resolveEffectiveCompactionReserveTokens({
    contextTokenBudget,
    reserveTokens: params.reserveTokens,
  });
  const promptBudgetBeforeReserve = Math.max(1, contextTokenBudget - effectiveReserveTokens);
  const overflowTokens = Math.max(0, estimatedPromptTokens - promptBudgetBeforeReserve);
  const toolResultReducibleChars =
    overflowTokens > 0
      ? (params.estimateRecoverableToolResultChars?.() ??
        estimateToolResultReductionPotential({
          messages: pressure.messages,
          contextWindowTokens: params.contextTokenBudget,
          maxCharsOverride: params.toolResultMaxChars,
          preserveSentToolResults: true,
        }).maxReducibleChars)
      : 0;
  const overflowChars = overflowTokens * CHARS_PER_TOKEN_ESTIMATE;
  const truncationBufferChars = TRUNCATION_ROUTE_BUFFER_TOKENS * CHARS_PER_TOKEN_ESTIMATE;
  const truncateOnlyThresholdChars = Math.max(
    overflowChars + truncationBufferChars,
    Math.ceil(overflowChars * 1.5),
  );

  // Choose truncate-only only when available reduction comfortably exceeds the overflow.
  const route: PreemptiveCompactionRoute =
    overflowTokens > 0
      ? toolResultReducibleChars <= 0
        ? "compact_only"
        : toolResultReducibleChars >= truncateOnlyThresholdChars
          ? "truncate_tool_results_only"
          : "compact_then_truncate"
      : "fits";
  return {
    route,
    shouldCompact: route === "compact_only" || route === "compact_then_truncate",
    estimatedPromptTokens,
    pressureSource: pressure.source,
    promptBudgetBeforeReserve,
    overflowTokens,
    toolResultReducibleChars,
    effectiveReserveTokens,
  };
}

export function formatPrePromptPrecheckLog(params: {
  result: PreemptiveCompactionDecision;
  sessionKey?: string;
  sessionId?: string;
  provider: string;
  modelId: string;
  messageCount: number;
  unwindowedMessageCount?: number;
  contextTokenBudget: number;
  reserveTokens: number;
  sessionFile?: string;
}): string {
  const { result } = params;
  return (
    `[context-overflow-precheck] pre-prompt check ` +
    `sessionKey=${params.sessionKey ?? params.sessionId ?? "unknown"} ` +
    `provider=${params.provider}/${params.modelId} ` +
    `route=${result.route} ` +
    `estimatedPromptTokens=${result.estimatedPromptTokens} ` +
    `pressureSource=${result.pressureSource ?? "unknown"} ` +
    `promptBudgetBeforeReserve=${result.promptBudgetBeforeReserve} ` +
    `overflowTokens=${result.overflowTokens} ` +
    `toolResultReducibleChars=${result.toolResultReducibleChars} ` +
    `reserveTokens=${params.reserveTokens} ` +
    `effectiveReserveTokens=${result.effectiveReserveTokens} ` +
    `contextTokenBudget=${params.contextTokenBudget} ` +
    `messages=${params.messageCount} ` +
    `unwindowedMessages=${params.unwindowedMessageCount ?? params.messageCount} ` +
    `sessionFile=${params.sessionFile}`
  );
}

export function buildPrePromptContextBudgetStatus(params: {
  result: PreemptiveCompactionDecision;
  provider: string;
  modelId: string;
  messageCount: number;
  unwindowedMessageCount?: number;
  contextTokenBudget: number;
  reserveTokens: number;
  sessionId?: string;
  now?: number;
}): SessionContextBudgetStatus {
  const { result } = params;
  const remainingPromptBudgetTokens = Math.max(
    0,
    result.promptBudgetBeforeReserve - result.estimatedPromptTokens,
  );
  return {
    schemaVersion: 1,
    source: "pre-prompt-estimate",
    updatedAt: params.now ?? Date.now(),
    provider: params.provider,
    model: params.modelId,
    route: result.route,
    shouldCompact: result.shouldCompact,
    estimatedPromptTokens: result.estimatedPromptTokens,
    contextTokenBudget: Math.max(1, Math.floor(params.contextTokenBudget)),
    promptBudgetBeforeReserve: result.promptBudgetBeforeReserve,
    reserveTokens: Math.max(0, Math.floor(params.reserveTokens)),
    effectiveReserveTokens: result.effectiveReserveTokens,
    remainingPromptBudgetTokens,
    overflowTokens: result.overflowTokens,
    toolResultReducibleChars: result.toolResultReducibleChars,
    messageCount: Math.max(0, Math.floor(params.messageCount)),
    unwindowedMessageCount: Math.max(
      0,
      Math.floor(params.unwindowedMessageCount ?? params.messageCount),
    ),
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
  };
}
