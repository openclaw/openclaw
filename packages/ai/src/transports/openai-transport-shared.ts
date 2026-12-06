import type {
  AssistantMessage,
  Model,
  ModelRequestHeaders,
  OpenAICompletionsCompat,
  TextContent,
  ThinkingContent,
  ToolCall,
  Usage,
} from "@openclaw/llm-core";
import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatCompletionChunk } from "openai/resources/chat/completions.js";
import { getAiTransportHost } from "../host.js";
import { applyProviderReportedUsageCost, calculateCost } from "../model-utils.js";
import type { BaseOpenAIStreamOptions } from "../provider-options.js";
import { clampOpenAIPromptCacheKey } from "../providers/openai-prompt-cache.js";
import { headersToRecord } from "../utils/headers.js";
import { notifyProviderHttpResponse } from "./transport-stream-shared.js";

export { sortPromptCacheToolsByName as sortTransportToolsByName } from "../utils/prompt-cache-stability.js";

const OPENAI_RESPONSE_MODEL_HEADER_NAMES = new Set(["openai-model", "x-openai-model"]);
const OPENAI_RESPONSE_MODEL_EVENT_TYPES = new Set([
  "response.created",
  "response.in_progress",
  "response.completed",
  "response.done",
  "response.incomplete",
  "response.failed",
]);
const OPENAI_DATED_MODEL_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

export const GEMINI_THOUGHT_SIGNATURE_VALIDATOR_SKIP = "skip_thought_signature_validator";
export const log = {
  isEnabled(level: "debug" | "info" | "warn") {
    return getAiTransportHost().isLogEnabled?.("openai-transport", level) !== false;
  },
  debugLazy(build: () => string) {
    getAiTransportHost().logDebug("openai-transport", () => ({ message: build() }));
  },
  debug(message: string, data?: Record<string, unknown>) {
    getAiTransportHost().logDebug("openai-transport", () => ({ message, data }));
  },
  info(message: string, data?: Record<string, unknown>) {
    getAiTransportHost().logInfo("openai-transport", message, data);
  },
  warn(message: string, data?: Record<string, unknown>) {
    getAiTransportHost().logWarn("openai-transport", message, data);
  },
};

export type { OpenAICompletionsOptions } from "../provider-options.js";

function splitOpenAIResponseModelHeader(value: string | null | undefined): string[] {
  return value
    ? value
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
    : [];
}

function readOpenAIResponseModelHeaders(headers: Headers): string[] {
  return [...OPENAI_RESPONSE_MODEL_HEADER_NAMES].flatMap((name) =>
    splitOpenAIResponseModelHeader(headers.get(name)),
  );
}

function readOpenAIResponseModelHeaderRecord(headers: unknown): string[] {
  if (!isRecord(headers)) {
    return [];
  }
  return Object.entries(headers)
    .filter(([name]) => OPENAI_RESPONSE_MODEL_HEADER_NAMES.has(name.toLowerCase()))
    .flatMap(([, value]) =>
      typeof value === "string" ? splitOpenAIResponseModelHeader(value) : [],
    );
}

function readOpenAIResponseModelEvent(event: unknown): string[] {
  if (!isRecord(event)) {
    return [];
  }
  const response = isRecord(event.response) ? event.response : undefined;
  return [
    ...(OPENAI_RESPONSE_MODEL_EVENT_TYPES.has(String(event.type)) &&
    typeof response?.model === "string" &&
    response.model.trim()
      ? [response.model.trim()]
      : []),
    ...readOpenAIResponseModelHeaderRecord(response?.headers),
    ...readOpenAIResponseModelHeaderRecord(event.headers),
  ];
}

function reconcileOpenAIResponseModels(
  current: string | undefined,
  observed: string,
): string | undefined {
  if (!current || current === observed) {
    return observed;
  }
  const currentBase = current.replace(OPENAI_DATED_MODEL_SUFFIX, "");
  const observedBase = observed.replace(OPENAI_DATED_MODEL_SUFFIX, "");
  if (currentBase !== observedBase) {
    return undefined;
  }
  // Prefer dated provider evidence when the lifecycle event reports the
  // documented undated id and a response header reports its concrete release.
  if (currentBase === current && observedBase !== observed) {
    return observed;
  }
  if (observedBase === observed && currentBase !== current) {
    return current;
  }
  return undefined;
}

export function createResponseModelTracker(enabled = true) {
  let responseModel: string | undefined;
  const observe = (models: readonly string[]) => {
    for (const model of models) {
      const reconciled = reconcileOpenAIResponseModels(responseModel, model);
      if (!reconciled) {
        throw new Error("Conflicting OpenAI response model attestations");
      }
      responseModel = reconciled;
    }
  };
  const begin = (headers?: Headers) => {
    responseModel = undefined;
    if (enabled && headers) {
      observe(readOpenAIResponseModelHeaders(headers));
    }
  };
  const observeEvent = (event: unknown) => {
    if (enabled) {
      observe(readOpenAIResponseModelEvent(event));
    }
    return responseModel;
  };
  const resolve = () => responseModel;
  return {
    begin,
    observeEvent,
    resolve,
    track(
      response: Pick<Response, "headers"> | undefined,
      stream: AsyncIterable<unknown>,
    ): AsyncIterable<unknown> {
      if (!enabled) {
        return stream;
      }
      return (async function* () {
        begin(response?.headers);
        for await (const event of stream) {
          observeEvent(event);
          yield event;
        }
      })();
    },
    terminalOptions: enabled ? { resolveResponseModel: resolve } : {},
  };
}

export function resolveOpenAIClientBaseUrl(
  model: Pick<Model, "provider" | "baseUrl">,
  baseUrl: string | undefined = model.baseUrl,
): string | undefined {
  if (baseUrl?.trim()) {
    return baseUrl;
  }
  if (model.provider.trim().toLowerCase() === "openai") {
    return undefined;
  }
  // The OpenAI SDK defaults a missing endpoint to api.openai.com. Only OpenAI may
  // inherit that default; otherwise a third-party bearer token can cross providers.
  throw new Error(
    `Provider "${model.provider}" requires an explicit base URL before using an OpenAI-compatible API. Reload provider metadata or configure an endpoint.`,
  );
}

export type OpenAICompletionsTextSource = "reasoning_detail" | "refusal";

export type OpenAICompletionsContentDelta =
  | { kind: "thinking"; signature?: string; text: string }
  | { kind: "text"; text: string; source?: OpenAICompletionsTextSource };

type OpenAICompletionsReasoningBatch = {
  readonly deltas: readonly OpenAICompletionsContentDelta[];
  readonly mirroredThinking: readonly string[];
  readonly hasThinking: boolean;
  readonly hasVisibleText: boolean;
};

const EMPTY_OPENAI_COMPLETIONS_REASONING_BATCH: OpenAICompletionsReasoningBatch = {
  deltas: [],
  mirroredThinking: [],
  hasThinking: false,
  hasVisibleText: false,
};

const OPENAI_COMPLETIONS_REASONING_FIELDS = [
  "reasoning_content",
  "reasoning",
  "reasoning_text",
] as const;

function appendOpenAICompletionsReasoningDelta(
  deltas: OpenAICompletionsContentDelta[],
  mirroredThinking: string[],
  next: OpenAICompletionsContentDelta,
): void {
  const previous = deltas[deltas.length - 1];
  if (
    !previous ||
    previous.kind !== next.kind ||
    (next.kind === "thinking" &&
      previous.kind === "thinking" &&
      previous.signature !== next.signature)
  ) {
    deltas.push(next);
    if (next.kind === "thinking") {
      mirroredThinking.push(next.text);
    }
    return;
  }
  previous.text += next.text;
  if (next.kind === "thinking") {
    mirroredThinking[mirroredThinking.length - 1] += next.text;
  }
}

export function readOpenAICompletionsReasoningBatch(
  delta: Record<string, unknown>,
  visibleReasoningDetailTypes: ReadonlySet<string>,
): OpenAICompletionsReasoningBatch {
  let deltas: OpenAICompletionsContentDelta[] | undefined;
  const mirroredThinking: string[] = [];
  const reasoningDetails = delta.reasoning_details;
  if (Array.isArray(reasoningDetails)) {
    for (const detail of reasoningDetails) {
      if (!isRecord(detail)) {
        continue;
      }
      const detailText = detail.type === "reasoning.summary" ? detail.summary : detail.text;
      if (typeof detailText !== "string" || !detailText) {
        continue;
      }
      if (detail.type === "reasoning.text" || detail.type === "reasoning.summary") {
        deltas ??= [];
        appendOpenAICompletionsReasoningDelta(deltas, mirroredThinking, {
          kind: "thinking",
          signature: "reasoning_details",
          text: detailText,
        });
        continue;
      }
      // Compat-classified visible details are explicit output items. Preserve
      // their order with adjacent structured thinking instead of inferring commentary.
      if (typeof detail.type === "string" && visibleReasoningDetailTypes.has(detail.type)) {
        deltas ??= [];
        appendOpenAICompletionsReasoningDelta(deltas, mirroredThinking, {
          kind: "text",
          text: detailText,
          source: "reasoning_detail",
        });
      }
    }
  }
  if (mirroredThinking.length === 0) {
    for (const field of OPENAI_COMPLETIONS_REASONING_FIELDS) {
      const value = delta[field];
      if (typeof value === "string" && value.length > 0) {
        deltas ??= [];
        appendOpenAICompletionsReasoningDelta(deltas, mirroredThinking, {
          kind: "thinking",
          signature: field,
          text: value,
        });
        break;
      }
    }
  }
  if (!deltas) {
    return EMPTY_OPENAI_COMPLETIONS_REASONING_BATCH;
  }
  return {
    deltas,
    mirroredThinking,
    hasThinking: mirroredThinking.length > 0,
    hasVisibleText: mirroredThinking.length < deltas.length,
  };
}

type OpenAIModeCompatInput = Omit<OpenAICompletionsCompat, "thinkingFormat"> & {
  thinkingFormat?: string;
  requiresStringContent?: boolean;
  strictMessageKeys?: boolean;
  unsupportedToolSchemaKeywords?: unknown;
  omitEmptyArrayItems?: unknown;
  visibleReasoningDetailTypes?: string[];
};

export type OpenAIModeModel = Omit<Model, "compat"> & {
  compat?: OpenAIModeCompatInput | null;
};

export type MutableAssistantOutput = Omit<AssistantMessage, "content" | "usage"> & {
  content: Array<TextContent | ThinkingContent | ToolCall>;
  usage: Usage & {
    reasoningTokens?: number;
  };
};

// Boundary events carry `partial` so consumers can replace their state
// wholesale; text-delta events omit it (per-token snapshots would be
// retained) and rely on append semantics instead. The partial must therefore
// be detached from the transport's live AssistantMessage: both OpenAI
// transports mutate blocks in place (e.g. appends happen before the delta
// event is pushed), so an aliased snapshot lets a consumer double-apply the
// very delta event that follows — text doubles until the next partial heals
// it. Boundary events are not per-token, so copying here is bounded.
// The event unions are heterogeneous (not every member carries `partial`),
// so presence is checked at runtime instead of via a constrained signature.
export function detachPartialSnapshot<TEvent>(event: TEvent): TEvent {
  // SAFETY: event unions are heterogeneous; runtime presence check verifies `partial`.
  const source = event as { partial?: AssistantMessage };
  if (!source.partial) {
    return event;
  }
  const partial = source.partial;
  return {
    ...event,
    partial: {
      ...partial,
      // Copy text blocks only. The double-apply hazard is text_delta-specific
      // (agent-core appends only text_delta; every other delta kind carries
      // its own partial and is replaced wholesale). The other block kinds are
      // identity-owned by their consumers and must stay referenced:
      // thinking blocks record append facts in a WeakMap keyed by the
      // original object (copying would force quadratic prefix
      // rescans), and tool blocks are normalized in place by consumers
      // against the transport-owned output.
      content: partial.content.map((block) =>
        block.type === "text" ? Object.assign({}, block) : block,
      ),
    },
  } as TEvent; // SAFETY: TEvent survives the spread; only `partial` is rebuilt.
}

export function parseOpenAICompletionsUsage(
  rawUsage: NonNullable<ChatCompletionChunk["usage"]> & {
    cost?: unknown;
    is_byok?: unknown;
    cost_details?: { upstream_inference_cost?: unknown } | null;
    cache_creation_input_tokens?: number;
    cached_tokens?: number;
    prompt_cache_hit_tokens?: number;
    prompt_tokens_details?: { cache_creation_input_tokens?: number };
  },
  model: Model,
  options?: {
    includeReasoningTokens?: boolean;
    /** Effective `x-cortecs-cost-unit` sent with the request, after caller overrides. */
    cortecsCostUnit?: string | null;
  },
): MutableAssistantOutput["usage"] {
  const reportedCacheRead =
    rawUsage.prompt_tokens_details?.cached_tokens ??
    rawUsage.prompt_cache_hit_tokens ??
    rawUsage.cached_tokens;
  const reportedCacheWrite =
    rawUsage.prompt_tokens_details?.cache_write_tokens ??
    rawUsage.prompt_tokens_details?.cache_creation_input_tokens ??
    rawUsage.cache_creation_input_tokens;
  const cacheRead = reportedCacheRead ?? 0;
  const cacheWrite = reportedCacheWrite ?? 0;
  const input = Math.max(0, (rawUsage.prompt_tokens || 0) - cacheRead - cacheWrite);
  const output = rawUsage.completion_tokens || 0;
  const reasoningTokens = asFiniteNumber(rawUsage.completion_tokens_details?.reasoning_tokens);
  const hasCoherentContext =
    [
      rawUsage.prompt_tokens,
      rawUsage.completion_tokens,
      rawUsage.total_tokens,
      cacheRead,
      cacheWrite,
    ].every((value) => typeof value === "number" && Number.isFinite(value) && value >= 0) &&
    rawUsage.prompt_tokens >= cacheRead + cacheWrite &&
    rawUsage.total_tokens >= rawUsage.prompt_tokens + rawUsage.completion_tokens;
  const usage: MutableAssistantOutput["usage"] = {
    input,
    output,
    cacheRead,
    cacheWrite,
    cacheTelemetry: {
      state:
        reportedCacheRead !== undefined || reportedCacheWrite !== undefined
          ? "available"
          : "unavailable",
    },
    // Managed transport exposes reasoning telemetry; the shipped package Usage shape does not.
    ...(options?.includeReasoningTokens !== false && reasoningTokens !== undefined
      ? { reasoningTokens }
      : {}),
    contextUsage: hasCoherentContext
      ? {
          state: "available",
          promptTokens: rawUsage.prompt_tokens,
          totalTokens: Math.max(input + output + cacheRead + cacheWrite, rawUsage.total_tokens),
        }
      : { state: "unavailable" },
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  calculateCost(model, usage);
  applyProviderReportedUsageCost(
    usage,
    resolveBilledUsageCost(rawUsage, model, options?.cortecsCostUnit),
  );
  return usage;
}

// Cortecs reports `usage.cost` in credits (1,000,000 credits = EUR 1) unless the request selects
// a unit with this header: https://docs.cortecs.ai/api/chat-completions
const CORTECS_COST_UNIT_HEADER = "x-cortecs-cost-unit";

function isCortecsEndpoint(model: Pick<Model, "baseUrl">): boolean {
  return URL.parse(model.baseUrl?.trim() ?? "")?.hostname.toLowerCase() === "api.cortecs.ai";
}

/** Returns the last Cortecs cost unit across header sets, in the order they are merged. */
export function readCortecsCostUnit(
  ...headerSets: (ModelRequestHeaders | undefined)[]
): string | null | undefined {
  let unit: string | null | undefined;
  for (const headers of headerSets) {
    for (const [name, value] of Object.entries(headers ?? {})) {
      if (name.toLowerCase() === CORTECS_COST_UNIT_HEADER) {
        unit = value;
      }
    }
  }
  return unit;
}

/** Requests USD usage costs from Cortecs unless provider or caller headers choose a unit. */
export function addCortecsCostUnitHeader(
  model: Pick<Model, "baseUrl">,
  headers: ModelRequestHeaders,
  callerHeaders?: ModelRequestHeaders,
): void {
  if (isCortecsEndpoint(model) && readCortecsCostUnit(headers, callerHeaders) === undefined) {
    headers[CORTECS_COST_UNIT_HEADER] = "USD";
  }
}

// OpenRouter BYOK `cost` is only its fee; the upstream provider bills inference to the user's key.
// Without the upstream amount the fee would understate spend, so keep the catalog estimate.
function resolveBilledUsageCost(
  rawUsage: Parameters<typeof parseOpenAICompletionsUsage>[0],
  model: Model,
  cortecsCostUnit: string | null | undefined,
) {
  // Cortecs costs are USD only when the sent request selected USD; credits, EUR, and an omitted
  // header are not USD totals, so keep the catalog estimate.
  if (isCortecsEndpoint(model) && cortecsCostUnit?.trim().toUpperCase() !== "USD") {
    return undefined;
  }
  if (rawUsage.is_byok !== true) {
    return rawUsage.cost;
  }
  const fee = asFiniteNumber(rawUsage.cost);
  const upstream = asFiniteNumber(rawUsage.cost_details?.upstream_inference_cost);
  return fee !== undefined && upstream !== undefined && upstream >= 0 ? fee + upstream : undefined;
}

export function createOpenAIResponseHook(
  onResponse: BaseOpenAIStreamOptions["onResponse"],
  response: Response,
  model: Model,
): (() => void | Promise<void>) | undefined {
  return onResponse
    ? () =>
        onResponse({ status: response.status, headers: headersToRecord(response.headers) }, model)
    : undefined;
}

export function createOpenAIProviderAcceptanceHook(
  options: Pick<BaseOpenAIStreamOptions, "onResponse" | "signal"> | undefined,
  response: Response,
  model: Model,
): () => Promise<void> {
  return () => notifyProviderHttpResponse({ options, response, model });
}

export function withOpenAIErrorResponseHook(
  fetch: typeof globalThis.fetch,
  onResponse: BaseOpenAIStreamOptions["onResponse"],
  model: Model,
): typeof globalThis.fetch {
  return async (input, init) => {
    const response = await fetch(input, init);
    // The SDK consumes rejected bodies before exposing its response promise.
    if (!response.ok) {
      await notifyProviderHttpResponse({
        options: { onResponse },
        response,
        model,
        signal: init?.signal ?? (input instanceof Request ? input.signal : undefined),
      });
    }
    return response;
  };
}

/** Measure one UTF-8 append without double-counting a surrogate pair split across chunks. */
export function measureUtf8AppendBytes(bufferEndsWithHighSurrogate: boolean, chunk: string) {
  let bytes = Buffer.byteLength(chunk, "utf8");
  if (!chunk) {
    return { bytes, endsWithHighSurrogate: bufferEndsWithHighSurrogate };
  }
  const nextCodeUnit = chunk.charCodeAt(0);
  if (bufferEndsWithHighSurrogate && nextCodeUnit >= 0xdc00 && nextCodeUnit <= 0xdfff) {
    // Each isolated surrogate counts as three UTF-8 bytes; the joined scalar is four.
    bytes -= 2;
  }
  const finalCodeUnit = chunk.charCodeAt(chunk.length - 1);
  return {
    bytes,
    endsWithHighSurrogate: finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff,
  };
}

export function resolvePromptCacheKey(
  options: Pick<BaseOpenAIStreamOptions, "promptCacheKey" | "sessionId"> | undefined,
  cacheRetention: "short" | "long" | "none",
): string | undefined {
  if (cacheRetention === "none") {
    return undefined;
  }
  return clampOpenAIPromptCacheKey(options?.promptCacheKey ?? options?.sessionId);
}

export function isOpenAICompletionsThinkingEnabled(effort: string): boolean {
  const normalized = effort.trim().toLowerCase();
  return normalized !== "off" && normalized !== "none";
}

export function readOpenAICompletionsContentDeltas(
  content: unknown,
  topLevelRefusal?: unknown,
  mirroredThinking: readonly string[] = [],
): OpenAICompletionsContentDelta[] {
  let deltas = readOpenAICompletionsContentPartDeltas(content);
  if (mirroredThinking.length > 0) {
    const structuredThinking = deltas
      .filter((delta) => delta.kind === "thinking")
      .map((delta) => delta.text);
    const mirrorsCombinedThinking =
      structuredThinking.length > 1 && mirroredThinking.includes(structuredThinking.join(""));
    // Suppress exact same-chunk mirrors, not independent structured thoughts.
    deltas = deltas.filter(
      (delta) =>
        delta.kind !== "thinking" ||
        (!mirrorsCombinedThinking && !mirroredThinking.includes(delta.text)),
    );
  }
  if (typeof topLevelRefusal !== "string" || !topLevelRefusal) {
    return deltas;
  }
  const structuredRefusals = deltas
    .filter((delta) => delta.kind === "text" && delta.source === "refusal")
    .map((delta) => delta.text);
  // Compatible providers may mirror one refusal as parts and a top-level field;
  // suppress only that exact duplicate, never distinct text or later chunks.
  if (
    structuredRefusals.some((refusal) => refusal === topLevelRefusal) ||
    (structuredRefusals.length > 1 && structuredRefusals.join("") === topLevelRefusal)
  ) {
    return deltas;
  }
  return [...deltas, { kind: "text", text: topLevelRefusal, source: "refusal" }];
}

function readOpenAICompletionsContentPartDeltas(content: unknown): OpenAICompletionsContentDelta[] {
  if (typeof content === "string") {
    return content ? [{ kind: "text", text: content }] : [];
  }
  if (Array.isArray(content)) {
    return content.flatMap(readOpenAICompletionsContentPartDeltas);
  }
  if (!content || typeof content !== "object") {
    return [];
  }
  const record = content as Record<string, unknown>;
  const type = typeof record.type === "string" ? record.type.toLowerCase() : "";
  // Compatible providers stream typed objects; direct coercion persists them
  // as "[object Object]" instead of preserving visible text and reasoning.
  const extractText = (value: unknown): string => {
    if (typeof value === "string") {
      return value;
    }
    if (Array.isArray(value)) {
      return value.map(extractText).join("");
    }
    if (value && typeof value === "object") {
      const nested = value as Record<string, unknown>;
      return extractText(nested.text ?? nested.content ?? nested.thinking ?? nested.refusal);
    }
    return "";
  };
  const text = extractText(record.text ?? record.content ?? record.thinking ?? record.refusal);
  if (!text) {
    return [];
  }
  // Thinking stays distinct so channel/UI policy controls its visibility.
  if (type.includes("thinking") || type.includes("reasoning")) {
    // Content parts supply no replay-field signature. Inventing "content"
    // overwrites the visible assistant answer on the next completion request.
    return [{ kind: "thinking", text }];
  }
  if (type === "refusal") {
    return [{ kind: "text", text, source: "refusal" }];
  }
  if (["text", "output_text"].includes(type) || type.endsWith(".output_text")) {
    return [{ kind: "text", text }];
  }
  return [];
}
