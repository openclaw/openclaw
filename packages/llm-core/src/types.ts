import type { TSchema } from "typebox";
import type {
  ModelDataCostRates,
  ModelDataMediaInputConfig,
  ModelDataRawPricingTier,
  ModelDataThinkingFormat,
  ModelDataThinkingLevel,
  ModelDataThinkingLevelMap,
  ModelRoutingMaxPrice,
  ModelRoutingPercentiles,
  ModelRoutingSortConfig,
} from "./model-data.js";
import type { AssistantMessageDiagnostic } from "./utils/diagnostics.js";
export type { AssistantMessageDiagnostic, DiagnosticErrorInfo } from "./utils/diagnostics.js";

export type KnownApi =
  | "openai-completions"
  | "mistral-conversations"
  | "openai-responses"
  | "azure-openai-responses"
  | "openai-chatgpt-responses"
  | "anthropic-messages"
  | "bedrock-converse-stream"
  | "google-generative-ai"
  | "google-interactions"
  | "google-vertex";

export type Api = KnownApi | (string & {});

export type KnownImagesApi = "openrouter-images";

export type ImagesApi = KnownImagesApi | (string & {});

export type Provider = string;

export type KnownImagesProvider = "openrouter";

export type ImagesProvider = string;

export type ThinkingLevel = Exclude<ModelDataThinkingLevel, "off">;
export type ModelThinkingLevel = ModelDataThinkingLevel;
export type ThinkingLevelMap = ModelDataThinkingLevelMap;

export interface ThinkingBudgets {
  minimal?: number;
  low?: number;
  medium?: number;
  high?: number;
  max?: number;
}

export type CacheRetention = "none" | "short" | "long";

export type Transport = "sse" | "websocket" | "websocket-cached" | "auto";

export type MaybePromise<T> = T | Promise<T>;

export interface ProviderResponse {
  status: number;
  headers: Record<string, string>;
}

export type ModelRequestHeaders = Record<string, string | null>;

export interface StreamOptions {
  temperature?: number;
  maxTokens?: number;
  responseFormat?: Record<string, unknown>;
  stop?: string[];
  signal?: AbortSignal;
  apiKey?: string;
  transport?: Transport;
  cacheRetention?: CacheRetention;
  cacheRetentionDefault?: CacheRetention;
  promptCacheTtl?: "30m" | "12h";
  cachePrewarm?: true;
  sessionId?: string;
  requestId?: string;
  promptCacheKey?: string;
  onPayload?: (payload: unknown, model: Model) => MaybePromise<unknown>;
  onResponse?: (response: ProviderResponse, model: Model) => void | Promise<void>;
  onProviderWait?: (reason: "response" | "slot" | null) => void;
  onActiveResponse?: (control: {
    steer(messages: readonly UserMessage[]): Promise<boolean>;
    prepareSteer?(messages: readonly UserMessage[]): Promise<(() => Promise<boolean>) | undefined>;
    needsContinuation?: () => boolean;
  }) => (() => void) | void;
  asyncToolExecution?: boolean;
  headers?: ModelRequestHeaders;
  timeoutMs?: number;
  /** @deprecated Ignored by built-in text transports; retries are owned by the host runner. */
  maxRetries?: number;
  maxRetryDelayMs?: number;
  metadata?: Record<string, unknown>;
}

export type ProviderStreamOptions = StreamOptions & Record<string, unknown>;

export interface ImagesOptions {
  signal?: AbortSignal;
  apiKey?: string;
  onPayload?: (payload: unknown, model: ImagesModel) => MaybePromise<unknown>;
  onResponse?: (response: ProviderResponse, model: ImagesModel) => void | Promise<void>;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
  maxRetryDelayMs?: number;
  metadata?: Record<string, unknown>;
}

export type ProviderImagesOptions = ImagesOptions & Record<string, unknown>;

export interface SimpleStreamOptions extends StreamOptions {
  openclawProviderRetryManaged?: boolean;
  serviceTier?: "default" | "priority";
  reasoning?: ModelThinkingLevel;
  thinkingBudgets?: ThinkingBudgets;
}

export type StreamFunction<
  TApi extends Api = Api,
  TOptions extends StreamOptions = StreamOptions,
> = (
  model: Model<TApi>,
  context: Context,
  options?: TOptions,
) => AssistantMessageEventStreamContract;

export type ImagesFunction<
  TApi extends ImagesApi = ImagesApi,
  TOptions extends ImagesOptions = ImagesOptions,
> = (
  model: ImagesModel<TApi>,
  context: ImagesContext,
  options?: TOptions,
) => Promise<AssistantImages>;

export interface TextSignatureV1 {
  v: 1;
  id: string;
  phase?: "commentary" | "final_answer";
}

export interface TextContent {
  type: "text";
  text: string;
  textSignature?: string;
}

export interface ThinkingContent {
  type: "thinking";
  thinking: string;
  thinkingSignature?: string;
  redacted?: boolean;
}

export interface ProviderReplayState {
  v: 1;
  type: string;
  id?: string;
  data: string;
  replayIndex?: number;
  provider: Provider;
  api: Api;
  model: string;
  baseUrlHash?: string;
  sessionHash?: string;
  authProfileHash?: string;
  resolvedModel?: string;
}

export interface ImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export interface ToolCall {
  async?: true;
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  partialJson?: string;
  argumentsSignature?: { value: string; raw: string };
  thoughtSignature?: string;
  thoughtSignatureFormat?: "google" | "provider_specific_fields" | "tool_call" | "function";
  executionMode?: "sequential" | "parallel";
  /** Display-only link to the enclosing call, such as a Code Mode script; never sent to providers. */
  parentToolCallId?: string;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheTelemetry?: { state: "available" | "unavailable" };
  /** Input and writes without a read measurement in a mixed set of calls. */
  cacheUnmeasuredInput?: number;
  cacheWrite1h?: number;
  cacheWrite5m?: number;
  usageReport?: { state: "available" | "unavailable" };
  generationTokensPerSecond?: number;
  contextUsage?:
    | { state: "available"; promptTokens: number; totalTokens: number }
    | { state: "unavailable" };
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
    status?: "complete" | "partial" | "unavailable";
    totalOrigin?: "provider-billed";
  };
}

export type ModelCostRates = ModelDataCostRates;

export type PricingTier = ModelCostRates & {
  range: [number, number];
};

export type RawPricingTier = ModelDataRawPricingTier;

type ModelCostCoverage = {
  /** Numeric transport placeholders for these buckets do not declare a price. */
  unpriced?: (keyof ModelCostRates)[];
};
/** Normalized pricing used by token accounting and usage summaries. */
export type ModelCostConfig = ModelCostRates &
  ModelCostCoverage & { tieredPricing?: PricingTier[] };
export type RawModelCostConfig = ModelCostRates &
  ModelCostCoverage & {
    tieredPricing?: RawPricingTier[];
  };

export type StopReason = "stop" | "length" | "toolUse" | "error" | "aborted";

export const PROVIDER_POST_DISPATCH_AMBIGUITY_ERROR_CODE = "PROVIDER_POST_DISPATCH_AMBIGUITY";
export const PROVIDER_FAILURE_WITH_OUTPUT_ERROR_CODE = "PROVIDER_FAILURE_WITH_OUTPUT";
export const REPETITIVE_OUTPUT_ERROR_CODE = "openclaw_repetitive_output";
export const DEGENERATE_OUTPUT_ERROR_CODE = "degenerate_output";
export const MALFORMED_TOOL_CALL_ARGUMENTS_ERROR_CODE = "malformed_tool_call_arguments";
export const OVERSIZED_TOOL_CALL_ARGUMENTS_ERROR_CODE = "oversized_tool_call_arguments";

export const DEFAULT_MISSING_TOOL_RESULT_TEXT =
  "Tool call interrupted before a result was recorded; its outcome is unknown. Retry only if the operation is read-only or safe to repeat. If it may have had side effects, verify the current state first instead of repeating it.";

export interface UserMessage {
  role: "user";
  synthetic?: true;
  content: string | (TextContent | ImageContent)[];
  timestamp: number;
  runtimeContext?: {
    retained?: boolean;
  };
  /**
   * @deprecated Use `runtimeContext` for text. Workers through v2026.9.35 still
   * need this marker. Remove only after the minimum supported plugin API
   * no longer includes v2026.9.7.
   */
  runtimeContextCarrier?: boolean;
  /**
   * @deprecated Use `runtimeContext.retained`. Keep this flag for legacy
   * readers and remove it with `runtimeContextCarrier`.
   */
  runtimeContextCarrierRetained?: boolean;
  operatorMessage?: { turnScoped: boolean };
  cacheCheckpoint?: false;
}

export const RUNTIME_CONTEXT_CUSTOM_TYPE = "openclaw.runtime-context";
export const RUNTIME_CONTEXT_BEGIN_MARKER = "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>";
export const RUNTIME_CONTEXT_END_MARKER = "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>";
export const RUNTIME_CONTEXT_HEADER = "OpenClaw runtime context:";
export const RUNTIME_CONTEXT_FOOTER = "End OpenClaw runtime context.";
const ESCAPED_RUNTIME_CONTEXT_FOOTER = "[[RUNTIME_CONTEXT_FOOTER_ESCAPED]]";

export function hasLegacyRuntimeContextEnvelope(content: string): boolean {
  return (
    content.startsWith(`${RUNTIME_CONTEXT_BEGIN_MARKER}\n`) &&
    content.endsWith(`\n${RUNTIME_CONTEXT_END_MARKER}`)
  );
}

export function escapeRuntimeContextFooter(content: string): string {
  return content.replaceAll(RUNTIME_CONTEXT_FOOTER, ESCAPED_RUNTIME_CONTEXT_FOOTER);
}

export function labelRuntimeContextText(content: string): string {
  return `${RUNTIME_CONTEXT_HEADER}\n${escapeRuntimeContextFooter(content)}\n${RUNTIME_CONTEXT_FOOTER}`;
}

export function labelRuntimeContextContent(
  content: string | TextContent[],
): string | TextContent[] {
  if (typeof content === "string") {
    return labelRuntimeContextText(content);
  }
  if (content.length === 0) {
    return [{ type: "text", text: `${RUNTIME_CONTEXT_HEADER}\n${RUNTIME_CONTEXT_FOOTER}` }];
  }
  return content.map((block, index) => ({
    ...block,
    text: [
      ...(index === 0 ? [RUNTIME_CONTEXT_HEADER] : []),
      escapeRuntimeContextFooter(block.text),
      ...(index === content.length - 1 ? [RUNTIME_CONTEXT_FOOTER] : []),
    ].join("\n"),
  }));
}

export function runtimeContextContentToText(content: string | TextContent[]): string {
  return typeof content === "string" ? content : content.map((block) => block.text).join("\n");
}

export type RuntimeContextMessage = Omit<UserMessage, "content"> & {
  content: string | TextContent[];
} & (
    | { runtimeContext: NonNullable<UserMessage["runtimeContext"]> }
    | { runtimeContextCarrier: true }
  );

export function hasRuntimeContextMarker(message: {
  role: string;
  runtimeContext?: unknown;
  runtimeContextCarrier?: unknown;
}): boolean {
  return (
    message.role === "user" &&
    (message.runtimeContext !== undefined || message.runtimeContextCarrier === true)
  );
}

export function isRuntimeContextMessage(message: {
  role: string;
  content?: unknown;
  runtimeContext?: unknown;
  runtimeContextCarrier?: unknown;
}): message is RuntimeContextMessage {
  const textOnlyContent =
    typeof message.content === "string" ||
    (Array.isArray(message.content) &&
      message.content.every(
        (part) =>
          typeof part === "object" &&
          part !== null &&
          "type" in part &&
          part.type === "text" &&
          "text" in part &&
          typeof part.text === "string",
      ));
  return textOnlyContent && hasRuntimeContextMarker(message);
}

export function readRuntimeContextMetadata(
  message: RuntimeContextMessage,
): NonNullable<UserMessage["runtimeContext"]> {
  if (message.runtimeContext !== undefined) {
    return message.runtimeContext;
  }
  return message.runtimeContextCarrierRetained === undefined
    ? {}
    : { retained: message.runtimeContextCarrierRetained };
}

export function setRuntimeContextRetention(
  message: RuntimeContextMessage,
  retained: boolean | undefined,
): void {
  message.runtimeContext = { ...readRuntimeContextMetadata(message), retained };
  message.runtimeContextCarrier = true;
  message.runtimeContextCarrierRetained = retained;
}

export type AssistantDeliveryTtsFacts = {
  tagged: true;
  text?: string;
  directives?: Array<{
    provider?: string;
    values: Record<string, string>;
  }>;
};

export interface AssistantMessage {
  role: "assistant";
  content: (TextContent | ThinkingContent | ToolCall)[];
  openclawSplitAnswer?: true;
  openclawToolTurnEnded?: true;
  openclawDelivery?: {
    audioAsVoice?: true;
    mediaUrls?: string[];
    replyToCurrent?: true;
    replyToId?: string;
    sourceMessageId?: string;
    /** @deprecated Ignored; omit this field. Retained until the next Plugin SDK major. */
    textPhaseRequiresTerminal?: true;
    tts?: AssistantDeliveryTtsFacts;
  };
  api: Api;
  provider: Provider;
  model: string;
  responseModel?: string;
  responseAccessProgram?: "standard" | "daybreak_blue" | "daybreak_red" | null;
  responseId?: string;
  providerReplay?: ProviderReplayState;
  turnId?: string;
  diagnostics?: AssistantMessageDiagnostic[];
  usage: Usage;
  stopReason: StopReason;
  endTurn?: boolean;
  errorMessage?: string;
  errorCode?: string;
  itemConflictRecovery?: "deferred" | "recovered" | "failed";
  rejectedEarlierItem?: string;
  errorType?: string;
  errorBody?: string;
  retryAfterMs?: number | null;
  timestamp: number;
}

export function isPendingSplitAnswer(message: {
  openclawSplitAnswer?: unknown;
  stopReason?: unknown;
  endTurn?: unknown;
}): boolean {
  return (
    message.openclawSplitAnswer === true &&
    (message.stopReason === "toolUse" ||
      message.stopReason === "length" ||
      (message.stopReason === "stop" && message.endTurn === false))
  );
}

export interface ToolResultMessage<TDetails = unknown> {
  role: "toolResult";
  openclawRecoveryPending?: boolean;
  toolCallId: string;
  toolName: string;
  content: (TextContent | ImageContent)[];
  details?: TDetails;
  isError: boolean;
  timestamp: number;
}

export type HistoryUsage = Omit<Usage, "cost"> & { cost?: Usage["cost"] };

export type AssistantHistoryMessage = Omit<AssistantMessage, "usage"> & { usage: HistoryUsage };

export type Message = UserMessage | AssistantHistoryMessage | ToolResultMessage;

export type ImagesInputContent = TextContent | ImageContent;
export type ImagesOutputContent = TextContent | ImageContent;

export interface ImagesContext {
  input: ImagesInputContent[];
}

export type ImagesStopReason = "stop" | "error" | "aborted";

export interface AssistantImages {
  api: ImagesApi;
  provider: ImagesProvider;
  model: string;
  output: ImagesOutputContent[];
  responseId?: string;
  usage?: Usage;
  stopReason: ImagesStopReason;
  errorMessage?: string;
  timestamp: number;
}

export interface Tool<TParameters extends TSchema = TSchema> {
  name: string;
  description: string;
  parameters: TParameters;
  async?: false;
}

export interface PreparedSystemPrompt {
  readonly text: string;
  readonly stripped: string;
  readonly instructions: string;
  readonly relocation?: Readonly<{ remainingPrompt: string; relocatable: string }> | null;
}

export interface Context {
  systemPrompt?: string;
  preparedSystemPrompt?: PreparedSystemPrompt;
  messages: Message[];
  tools?: Tool[];
}

export type AssistantMessageEvent =
  | { type: "start"; partial: AssistantMessage }
  | { type: "text_start"; contentIndex: number; partial: AssistantMessage }
  | {
      type: "text_delta";
      contentIndex: number;
      delta: string;
      partial?: AssistantMessage;
      buffered?: true;
    }
  | { type: "text_end"; contentIndex: number; content: string; partial: AssistantMessage }
  | { type: "thinking_start"; contentIndex: number; partial: AssistantMessage }
  | {
      type: "thinking_delta";
      contentIndex: number;
      delta: string;
      partial: AssistantMessage;
      buffered?: true;
    }
  | { type: "thinking_end"; contentIndex: number; content: string; partial: AssistantMessage }
  | { type: "toolcall_start"; contentIndex: number; partial: AssistantMessage; buffered?: true }
  | {
      type: "toolcall_delta";
      contentIndex: number;
      delta: string;
      partial: AssistantMessage;
      buffered?: true;
    }
  | { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall; partial: AssistantMessage }
  | {
      type: "done";
      reason: Extract<StopReason, "stop" | "length" | "toolUse">;
      message: AssistantMessage;
    }
  | { type: "error"; reason: Extract<StopReason, "aborted" | "error">; error: AssistantMessage };

export interface AssistantMessageEventStreamContract extends AsyncIterable<AssistantMessageEvent> {
  push(event: AssistantMessageEvent): void;
  end(result?: AssistantMessage): void;
  result(): Promise<AssistantMessage>;
}

export interface AssistantMessageEventStreamLike extends AsyncIterable<AssistantMessageEvent> {
  result(): Promise<AssistantMessage>;
}

export interface OpenAICompletionsCompat {
  /** Explicit false disables tool schemas, controls and native replay on this model. */
  supportsTools?: boolean;
  supportsStore?: boolean;
  supportsDeveloperRole?: boolean;
  supportsReasoningEffort?: boolean;
  supportedReasoningEfforts?: string[];
  reasoningEffortMap?: Record<string, string>;
  supportsUsageInStreaming?: boolean;
  maxTokensField?: "max_completion_tokens" | "max_tokens";
  requiresToolResultName?: boolean;
  requiresAssistantAfterToolResult?: boolean;
  requiresThinkingAsText?: boolean;
  requiresReasoningContentOnAssistantMessages?: boolean;
  thinkingFormat?: ModelDataThinkingFormat;
  openRouterRouting?: OpenRouterRouting;
  vercelGatewayRouting?: VercelGatewayRouting;
  zaiToolStream?: boolean;
  supportsStrictMode?: boolean;
  supportsJsonSchemaResponseFormat?: boolean;
  cacheControlFormat?: "anthropic";
  sendSessionAffinityHeaders?: boolean;
  supportsPromptCacheKey?: boolean;
  supportsLongCacheRetention?: boolean;
  seedField?: "seed" | "random_seed";
  emitsDsmlToolCalls?: boolean;
  requiresTypedUnionBranches?: boolean;
  requiresNonEmptyUserOrAssistantMessage?: boolean;
  cacheControlSystemOnly?: boolean;
  cacheControlSharedSystem?: boolean;
}

export interface OpenAIResponsesCompat {
  supportedServiceTiers?: string[];
  retryOnServiceTierNotAllowed?: boolean;
  supportsStrictMode?: boolean;
  supportsDeveloperRole?: boolean;
  supportsReasoningEffort?: boolean;
  supportedReasoningEfforts?: string[];
  reasoningEffortMap?: Record<string, string>;
  supportsTemperature?: boolean;
  supportsTopP?: boolean;
  sendSessionIdHeader?: boolean;
  supportsPromptCacheKey?: boolean;
  supportsLongCacheRetention?: boolean;
  supportsInstructions?: boolean;
  cachesInstructions?: boolean;
  supportsResponsesContinuation?: boolean;
}

export interface AnthropicMessagesCompat {
  supportsTemperature?: boolean;
  /** Explicit false disables tool schemas, controls and native replay on this model. */
  supportsTools?: boolean;
  supportsEagerToolInputStreaming?: boolean;
  supportsLongCacheRetention?: boolean;
  sendSessionAffinityHeaders?: boolean;
  supportsCacheControlOnTools?: boolean;
  allowEmptySignature?: boolean;
  inputTokensIncludeCacheRead?: boolean;
}

export interface OpenRouterRouting {
  allow_fallbacks?: boolean;
  require_parameters?: boolean;
  data_collection?: "deny" | "allow";
  zdr?: boolean;
  enforce_distillable_text?: boolean;
  order?: string[];
  only?: string[];
  ignore?: string[];
  quantizations?: string[];
  sort?: string | ModelRoutingSortConfig;
  max_price?: ModelRoutingMaxPrice;
  preferred_min_throughput?: number | ModelRoutingPercentiles;
  preferred_max_latency?: number | ModelRoutingPercentiles;
}

export interface VercelGatewayRouting {
  only?: string[];
  order?: string[];
}

export interface Model<TApi extends Api = Api> {
  id: string;
  wireModelId?: string;
  promptCacheKeyScope?: "session";
  name: string;
  api: TApi;
  provider: Provider;
  baseUrl: string;
  remote?: true;
  reasoning: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
  catalogReasoningEfforts?: boolean;
  input: ("text" | "image")[];
  cost: RawModelCostConfig;
  contextWindow?: number;
  contextTokens?: number;
  parameterCount?: number;
  family?: string;
  maxTokens: number;
  params?: Record<string, unknown>;
  headers?: ModelRequestHeaders;
  authHeader?: boolean;
  compat?: TApi extends "openai-completions"
    ? OpenAICompletionsCompat
    : TApi extends
          | "openai-responses"
          | "azure-openai-responses"
          | "openai-chatgpt-responses"
          | "openai-codex-responses"
      ? OpenAIResponsesCompat
      : TApi extends "anthropic-messages"
        ? AnthropicMessagesCompat
        : never;
  mediaInput?: ModelDataMediaInputConfig;
  imageTokenProfile?: "openai-astra-patches";
}

export interface ImagesModel<TApi extends ImagesApi = ImagesApi> extends Omit<
  Model,
  "api" | "provider" | "reasoning" | "contextWindow" | "maxTokens" | "compat"
> {
  api: TApi;
  provider: ImagesProvider;
  output: ("text" | "image")[];
}

export type StreamFn = (
  model: Model,
  context: Context,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStreamLike | Promise<AssistantMessageEventStreamLike>;

export type CompleteSimpleFn = (
  model: Model,
  context: Pick<Context, "systemPrompt" | "messages">,
  options?: SimpleStreamOptions,
) => Promise<AssistantMessage>;

export type ValidateToolArgumentsFn = (tool: Tool, toolCall: ToolCall) => unknown;

export type RuntimeContextDataRange = { start: number; end: number };

const dataRanges = Symbol("openclaw.runtimeContextDataRanges");
type RuntimeContextDataCarrier = {
  content: unknown;
  [dataRanges]?: { text: string; ranges: readonly RuntimeContextDataRange[] };
};

export function getRuntimeContextDataText(message: RuntimeContextDataCarrier): string | undefined {
  const { content } = message;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content) && content.length === 1 && content[0]?.type === "text") {
    const text: unknown = content[0].text;
    return typeof text === "string" ? text : undefined;
  }
  return undefined;
}

export function setRuntimeContextDataRanges(
  message: RuntimeContextDataCarrier,
  ranges: readonly RuntimeContextDataRange[],
) {
  const text = getRuntimeContextDataText(message);
  if (text !== undefined && ranges.length) {
    message[dataRanges] = { text, ranges };
  } else {
    delete message[dataRanges];
  }
}

export function getRuntimeContextDataRanges(message: RuntimeContextDataCarrier) {
  const binding = message[dataRanges];
  return binding && binding.text === getRuntimeContextDataText(message)
    ? binding.ranges
    : undefined;
}
