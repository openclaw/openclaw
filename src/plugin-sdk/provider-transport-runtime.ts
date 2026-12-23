import { providerToolResultObserver } from "@openclaw/ai/internal/shared";

export function copyProviderToolResultObserver(source: object | undefined, target: object): void {
  providerToolResultObserver.copy(source, target);
}

export { buildGuardedModelFetch } from "../agents/provider-transport-fetch.js";
export { buildOpenAICompletionsParams } from "../agents/openai-transport-stream.js";
export { buildAssistantMessage } from "../agents/stream-message-shared.js";
/** @deprecated Bundled provider option composition; not a third-party SDK contract. */
export { applyAnthropicThinkingOptions } from "@openclaw/ai/internal/anthropic";
/** @deprecated Bundled provider transport primitives; not a third-party SDK contract. */
export { clampMaxTokensToModel, iterateSseFrames } from "@openclaw/ai/internal/shared";
export {
  prepareSystemPrompt,
  sortPromptCacheToolsByName,
  splitSystemPromptCacheBoundary,
  stripSystemPromptCacheBoundary,
} from "@openclaw/ai/internal/shared";
export { transformTransportMessages } from "../agents/transport-message-transform.js";
export {
  describeToolResultMediaPlaceholder,
  describeUnsupportedToolResultMedia,
  extractToolResultText,
  formatToolResultText,
  isImageWithMediaPayload,
} from "@openclaw/ai/internal/shared";
export {
  buildGoogleGenerationConfig,
  buildGooglePerUserQuotaRequest,
  buildGoogleSimpleThinking,
  readGooglePlanErrorCode,
} from "@openclaw/ai/internal/google";
export {
  applyProviderPayloadHook,
  assertGoogleRequestSize,
  coerceTransportToolCallArguments,
  consumeGoogleGenerateContentStream,
  convertGoogleTools,
  createGoogleVideoPlaceholder,
  fitGoogleAudioHistory,
  GOOGLE_REQUEST_BYTES_EXCLUSIVE,
  GOOGLE_VIDEO_SLOT_OMISSION,
  materializeGoogleVideoSlots,
  prepareFinalModelRequestJson,
  type GoogleVideoSlots,
  projectGoogleMessages,
  replaceGooglePartWithText,
  requiresGoogleToolCallId,
  type GoogleStreamChunk,
  copyProviderAcceptanceObserver,
  createEmptyTransportUsage,
  createWritableTransportEventStream,
  createProviderWaitObserver,
  failTransportStream,
  finalizeTerminalToolCallArguments,
  finalizeTransportStream,
  MALFORMED_STREAMING_FRAGMENT_ERROR_MESSAGE,
  mergeTransportHeaders,
  notifyProviderHttpMetadata,
  notifyProviderHttpResponse,
  notifyProviderStreamOpened,
  parseTerminalToolCallArguments,
  sanitizeTransportPayloadText,
  withProviderAcceptanceObserver,
  type WritableTransportStream,
} from "@openclaw/ai/transports";
