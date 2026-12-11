/** Shared provider diagnostics. */
export * from "@openclaw/llm-core/diagnostics";
export { isResponsesOutputLimitToolCallError } from "../providers/openai-responses-terminal-usage.js";
export {
  ResponsesPersistentChainError,
  ResponsesPersistentCodeModeError,
  ResponsesPersistentDeadlineError,
  resolveResponsesOutputIdentityRetry,
} from "../transports/openai-responses-stream-errors.js";
export { projectDiagnosticValue, type DiagnosticProjectionPolicy } from "./credential-redaction.js";
export {
  configureProviderErrorRedactor,
  LOCAL_SERVICE_ERROR_CODE,
  type ProviderErrorRedactor,
} from "./provider-error.js";
export {
  hasRetryableConnectionErrorCode,
  isTransientNetworkError,
  WEBSOCKET_NON_RETRYABLE_CLOSE_ERROR_CODE,
} from "./retryable-network-errors.js";

export {
  emitModelTransportDebug,
  emitModelTransportError,
} from "../transports/model-transport-debug.js";
export {
  formatModelTransportDebugBaseUrl,
  formatModelTransportDebugUrl,
} from "../transports/model-transport-url.js";
