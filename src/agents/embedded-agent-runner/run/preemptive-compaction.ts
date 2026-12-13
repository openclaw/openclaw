import type { Model } from "@openclaw/llm-core";
import type { SessionContextBudgetStatus } from "../../../config/sessions.js";
import { resolveEffectiveCompactionReserveTokens } from "../../agent-compaction-constants.js";
import type { AgentMessage, StreamFn } from "../../runtime/index.js";
import { calculateContextTokens } from "../../runtime/index.js";
import {
  SAFETY_MARGIN,
  createFreshLlmBoundaryTokenEstimator,
  estimateRenderedPromptTokens,
  estimateToolSchemaTokens,
  type FixedRequestTokenPressure,
} from "../../sessions/context-token-pressure.js";
import type { MeasuredRequestContext } from "../prompt-cache-request-observer.js";
import { estimateToolResultReductionPotential } from "../tool-result-truncation.js";
import type { PreemptiveCompactionRoute } from "./preemptive-compaction.types.js";
import { requestImagePressure } from "./request-image-pressure.js";

export type PreemptiveCompactionDecision = {
  route: PreemptiveCompactionRoute;
  shouldCompact: boolean;
  estimatedPromptTokens: number;
  pressureSource?: string;
  promptBudgetBeforeReserve: number;
  overflowTokens: number;
  toolResultReducibleChars: number;
  effectiveReserveTokens: number;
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
  model?: Pick<Model, "provider" | "id">,
): { index: number; totalTokens: number; unmeasured: AgentMessage[] } | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message && isProviderContextUsageBarrier(message)) {
      return undefined;
    }
    // Another model answered a different request, measured or not: a model-switch view
    // replays less history than an earlier measurement saw, a full replay more.
    if (
      model &&
      message?.role === "assistant" &&
      message.provider &&
      message.model &&
      (message.provider !== model.provider || message.model !== model.id)
    ) {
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
  imagePressure = requestImagePressure(params.model),
): TranscriptBoundaryTokenPressure {
  const boundaryPressure = normalizeLlmBoundaryTokenPressure(
    typeof params.llmBoundaryTokenPressure === "function"
      ? params.llmBoundaryTokenPressure()
      : params.llmBoundaryTokenPressure,
  );
  if (boundaryPressure) {
    return { ...boundaryPressure, messages: params.messages };
  }
  const { messages } = params;
  const boundary = resolveProviderContextBoundary(messages, params.route ?? params.model);
  const measuredTokens = boundary?.totalTokens;
  // The provider total owns transcript items through its assistant record. It has
  // no system-prompt provenance, so the current rendered prompt stays local too.
  const messagesForPressure = boundary
    ? [...boundary.unmeasured, ...messages.slice(boundary.index + 1)]
    : messages;
  const locallyEstimatedTokens = messagesForPressure.reduce(
    (sum, message) => sum + imagePressure.message(message),
    estimateRenderedPromptTokens(params),
  );
  return {
    estimatedPromptTokens:
      (measuredTokens ?? 0) +
      Math.ceil(locallyEstimatedTokens * SAFETY_MARGIN) +
      (boundary ? 0 : Math.max(0, params.toolSchemaTokens ?? 0)),
    source: measuredTokens !== undefined ? "provider_context_usage" : "transcript_estimate",
    messages,
  };
}

export function estimateLlmBoundaryTokenPressure(params: {
  messages: AgentMessage[];
  llmBoundaryTokenPressure?: LlmBoundaryTokenPressure | (() => LlmBoundaryTokenPressure);
  systemPrompt?: string;
  prompt: string;
  /** Prices images the way this model's provider bills them. */
  model?: Model;
  /** The request's route, when `model` is not given; another route's measurement is not reused. */
  route?: Pick<Model, "provider" | "id">;
  toolSchemaTokens?: number;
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
 * Prices the prompt against the compaction threshold. Rendered LLM boundary
 * pressure wins over local transcript estimates when supplied.
 */
export function shouldPreemptivelyCompactBeforePrompt(params: {
  messages: AgentMessage[];
  unwindowedMessages?: AgentMessage[];
  systemPrompt?: string;
  prompt: string;
  contextTokenBudget: number;
  reserveTokens: number;
  toolResultMaxChars?: number;
  toolSchemaTokens?: number;
  llmBoundaryTokenPressure?: LlmBoundaryTokenPressure | (() => LlmBoundaryTokenPressure);
  model?: Model;
  /** The request's route, when `model` is not given; another route's measurement is not reused. */
  route?: Pick<Model, "provider" | "id">;
  fixedTokenPressure?: FixedRequestTokenPressure;
}): PreemptiveCompactionDecision {
  const imagePressure = requestImagePressure(params.model);
  const outgoingDecision = resolveCompactionPressureDecision(
    estimateTranscriptBoundaryTokenPressure(params, imagePressure),
    params,
  );
  if (!params.unwindowedMessages || params.unwindowedMessages === params.messages) {
    return outgoingDecision;
  }
  const unwindowedTokenPressure = estimateTranscriptBoundaryTokenPressure(
    { ...params, messages: params.unwindowedMessages, llmBoundaryTokenPressure: undefined },
    imagePressure,
  );
  // Unwindowed history is diagnostic: its larger raw estimate reports the pressure
  // the context engine windowed away.
  return unwindowedTokenPressure.estimatedPromptTokens > outgoingDecision.estimatedPromptTokens
    ? resolveCompactionPressureDecision(
        { ...unwindowedTokenPressure, source: `unwindowed_${unwindowedTokenPressure.source}` },
        params,
      )
    : outgoingDecision;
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
  const boundary = resolveProviderContextBoundary(messages, model);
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
  model?: Model;
  previousRequest?: MeasuredRequestContext;
  fixedTokenPressure?: FixedRequestTokenPressure;
  contextTokenBudget: number;
  reserveTokens: number;
  toolResultMaxChars?: number;
}): PreemptiveCompactionDecision {
  return shouldPreemptivelyCompactBeforePrompt({
    ...params,
    messages: params.context.messages,
    systemPrompt: params.context.systemPrompt,
    prompt: "",
    llmBoundaryTokenPressure: () => estimateProjectedRequestTokenPressure(params),
  });
}

function resolveCompactionPressureDecision(
  pressure: Pick<TranscriptBoundaryTokenPressure, "messages" | "estimatedPromptTokens"> & {
    source: string;
  },
  params: { contextTokenBudget: number; reserveTokens: number; toolResultMaxChars?: number },
): PreemptiveCompactionDecision {
  const { estimatedPromptTokens } = pressure;
  const contextTokenBudget = Math.max(1, Math.floor(params.contextTokenBudget));
  const effectiveReserveTokens = resolveEffectiveCompactionReserveTokens({
    contextTokenBudget,
    reserveTokens: params.reserveTokens,
  });
  const promptBudgetBeforeReserve = Math.max(1, contextTokenBudget - effectiveReserveTokens);
  const overflowTokens = Math.max(0, estimatedPromptTokens - promptBudgetBeforeReserve);
  // Diagnostic: how much of the overflow the ingest-time tool-result cap could still reclaim.
  const toolResultReducibleChars =
    overflowTokens > 0
      ? estimateToolResultReductionPotential({
          messages: pressure.messages,
          contextWindowTokens: params.contextTokenBudget,
          maxCharsOverride: params.toolResultMaxChars,
          preserveSentToolResults: true,
        }).maxReducibleChars
      : 0;
  const route: PreemptiveCompactionRoute = overflowTokens > 0 ? "compact_only" : "fits";
  return {
    route,
    shouldCompact: route === "compact_only",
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
