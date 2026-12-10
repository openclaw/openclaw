import type {
  ResponseCreateParamsStreaming,
  ResponseOutputMessage,
  ResponseStreamEvent,
} from "openai/resources/responses/responses.js";
import type { ProviderToolResultObserver } from "../provider-options.js";
import type {
  AzureResponsesTextContentPart,
  AzureResponsesTextDeltaEvent,
} from "../providers/openai-responses-stream-compat.js";
import type { StreamOptions, Usage } from "../types.js";
import type { FirstStreamEventInternalOptions } from "../utils/stream-first-event-timeout.js";
import type { OpenAIResponsesReasoningReplayMetadata } from "./openai-responses-contracts.js";

type ResponsesTextContentPart =
  | ResponseOutputMessage["content"][number]
  | AzureResponsesTextContentPart;

export type CompletedResponse = Extract<
  ResponseStreamEvent,
  { type: "response.completed" }
>["response"];

export type ResponsesStreamOutputMessage = Omit<ResponseOutputMessage, "content"> & {
  content: ResponsesTextContentPart[] | null;
};

export type OpenAIResponsesStreamEvent =
  | ResponseStreamEvent
  | (Omit<Extract<ResponseStreamEvent, { type: "response.content_part.added" }>, "part"> & {
      part: Extract<ResponsesTextContentPart, { type: "text" }>;
    })
  | (Omit<Extract<ResponseStreamEvent, { type: "response.output_item.done" }>, "item"> & {
      item: ResponsesStreamOutputMessage;
    })
  | AzureResponsesTextDeltaEvent;

export type ResponsesStreamOptions = FirstStreamEventInternalOptions & {
  canRetryIdentityConflict?: () => boolean;
  asyncToolExecution?: boolean;
  onProviderToolResult?: ProviderToolResultObserver;
  /** The HTTP attempt that delivered the event; recovery can replace it mid-stream. */
  getResponseHeaders?: () => Headers | undefined;
  serviceTier?: ResponseCreateParamsStreaming["service_tier"];
  /** Lifetime from the dispatched payload, not the authored config (which a route may omit). */
  promptCacheTtl?: StreamOptions["promptCacheTtl"];
  onServiceTier?: (
    responseTier: CompletedResponse["service_tier"],
    response: Pick<CompletedResponse, "id" | "model" | "usage">,
  ) => void;
  resolveServiceTier?: (
    responseServiceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
    requestServiceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
  ) => ResponseCreateParamsStreaming["service_tier"] | undefined;
  applyServiceTierPricing?: (
    usage: Usage,
    serviceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
  ) => void;
  signal?: AbortSignal;
  reasoningReplayMetadata?: OpenAIResponsesReasoningReplayMetadata;
  resolveResponseModel?: () => string | undefined;
};
