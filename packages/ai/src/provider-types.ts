import type * as Llm from "@openclaw/llm-core";
import {
  PROVIDER_STATE_SCOPE,
  PROVIDER_STATE_SOURCE,
  type ProviderStateScope,
} from "./session-resources.js";
export type * from "./types.js";

export const providerAudioOmissions = new WeakMap<object, () => void>();
export const PROVIDER_CONTEXT_HANDOFF: unique symbol = Symbol("providerContextHandoff");
export const PROVIDER_MODEL_INPUT: unique symbol = Symbol("providerModelInput");
export const PROVIDER_DEFERRED_TOOL_NAMES: unique symbol = Symbol("providerDeferredToolNames");
export { PROVIDER_STATE_SCOPE, PROVIDER_STATE_SOURCE };
export const NATIVE_HISTORICAL_TOOL_CALL: unique symbol = Symbol("nativeHistoricalToolCall");

export function isMediaUserMessage(message: {
  role: string;
  runtimeContextCarrier?: unknown;
  runtimeContext?: unknown;
  operatorMessage?: unknown;
}): boolean {
  return (
    message.role === "user" &&
    !message.runtimeContextCarrier &&
    !message.runtimeContext &&
    !message.operatorMessage
  );
}

type TransportMedia = {
  readonly audio: "responses" | "blocks";
  readonly video?: "configured" | "declared";
};

const mediaByApi = new Map<string, TransportMedia>([
  ["openai-responses", { audio: "responses" }],
  ["openai-chatgpt-responses", { audio: "responses" }],
  ["openclaw-openai-chatgpt-responses-transport", { audio: "responses" }],
  ["openclaw-openai-responses-transport", { audio: "responses" }],
  ["azure-openai-responses", { audio: "responses" }],
  ["openclaw-azure-openai-responses-transport", { audio: "responses" }],
  ["openai-completions", { audio: "blocks", video: "configured" }],
  ["google-generative-ai", { audio: "blocks" }],
  ["openclaw-google-generative-ai-transport", { audio: "blocks" }],
  ["google-vertex", { audio: "blocks" }],
  ["google-interactions", { audio: "blocks", video: "declared" }],
  ["mistral-conversations", { audio: "blocks" }],
]);

export function transportMedia(api: string | undefined): TransportMedia | undefined {
  return api ? mediaByApi.get(api) : undefined;
}

export function acceptsAudioBlocks(api: string | undefined): boolean {
  return transportMedia(api)?.audio !== undefined;
}

export type AudioContent = Omit<Llm.ImageContent, "type"> & { type: "audio" };
export type VideoContent = Omit<Llm.ImageContent, "type"> & { type: "video" };
export type MediaContent = Llm.ImageContent | AudioContent | VideoContent;
export type ModelInputContent = Llm.TextContent | MediaContent;
export type ProviderUserMessage = Omit<Llm.UserMessage, "content"> & {
  readAudio?: true;
  content: string | ModelInputContent[];
};
export type ProviderMessage =
  | ProviderUserMessage
  | Llm.AssistantHistoryMessage
  | Llm.ToolResultMessage;
// Keep decoded tool audio out of the persisted transcript.
export type VideoToolClip = { marker: Llm.TextContent; text: string; data: string };
export const VIDEO_TOOL_AUDIO: unique symbol = Symbol("videoToolAudio");
export type ProviderContext = Omit<Llm.Context, "messages"> & {
  messages: ProviderMessage[];
  [VIDEO_TOOL_AUDIO]?: ReadonlyMap<string, VideoToolClip>;
};
export type ProviderModel<TApi extends Llm.Api = Llm.Api> = Omit<Llm.Model<TApi>, "input"> & {
  input: ModelInputContent["type"][];
};
export type ProviderContextHandoff = (() => Promise<ProviderContext>) & {
  hasAudio?: () => boolean;
};
export type ProviderStreamOptions = Llm.StreamOptions & {
  [PROVIDER_CONTEXT_HANDOFF]?: ProviderContextHandoff;
  [PROVIDER_MODEL_INPUT]?: ProviderModel["input"];
  [PROVIDER_DEFERRED_TOOL_NAMES]?: ReadonlySet<string>;
  [PROVIDER_STATE_SCOPE]?: ProviderStateScope;
  [PROVIDER_STATE_SOURCE]?: string;
};
export type ProviderStreamFunction<
  TApi extends Llm.Api = Llm.Api,
  TOptions extends Llm.StreamOptions = ProviderStreamOptions,
> = (
  model: ProviderModel<TApi>,
  context: ProviderContext,
  options?: TOptions,
) => Llm.AssistantMessageEventStreamContract;

export async function resolveProviderContext(
  context: Llm.Context | ProviderContext,
  options?: ProviderStreamOptions,
): Promise<ProviderContext> {
  return options?.[PROVIDER_CONTEXT_HANDOFF]?.() ?? context;
}
export type {
  ProviderContext as Context,
  ProviderMessage as Message,
  ProviderModel as Model,
  ProviderStreamFunction as StreamFunction,
};
