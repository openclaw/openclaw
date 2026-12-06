import type { PluginCapabilityCatalog } from "./capability-catalog.types.js";

/** Host operations stay native; catalog construction must not start sessions or read stores. */
export type PluginCapabilityCatalogContext = {
  /** @deprecated Use isProviderApiKeyConfiguredAsync. Final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
  isProviderApiKeyConfigured: typeof import("./provider-auth-availability.js").isProviderApiKeyConfigured;
  isProviderApiKeyConfiguredAsync?: typeof import("./provider-auth-availability.js").isProviderApiKeyConfiguredAsync;
  /** @deprecated Use isProviderAuthProfileConfiguredAsync. Final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
  isProviderAuthProfileConfigured: typeof import("./provider-auth-availability.js").isProviderAuthProfileConfigured;
  isProviderAuthProfileConfiguredAsync?: typeof import("./provider-auth-availability.js").isProviderAuthProfileConfiguredAsync;
  resolveAgentDir: typeof import("../agents/agent-scope-config.js").resolveAgentDir;
  createFiniteRealtimeTranscriptionSession: typeof import("../realtime-transcription/finite-session.js").createFiniteRealtimeTranscriptionSession;
  createRealtimeTranscriptionWebSocketSession: typeof import("../realtime-transcription/websocket-session.js").createRealtimeTranscriptionWebSocketSession;
  resolveProviderRequestHeaders: typeof import("../agents/provider-request-config.js").resolveProviderRequestHeaders;
  resolveProviderAuthProfileApiKey: typeof import("./provider-auth-availability.js").resolveProviderAuthProfileApiKey;
  resolveApiKeyForProvider: typeof import("./runtime/runtime-model-auth.runtime.js").resolveProviderRuntimeApiKey;
  /** @deprecated Use the host context's captureWsEventAsync; final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  captureWsEvent: typeof import("../proxy-capture/runtime.js").captureWsEvent;
  createDebugProxyWebSocketAgent: typeof import("../proxy-capture/env.js").createDebugProxyWebSocketAgent;
  resolveDebugProxySettings: typeof import("../proxy-capture/env.js").resolveDebugProxySettings;
  fetchWithSsrFGuard: typeof import("../infra/net/fetch-guard.js").fetchWithSsrFGuard;
  createProviderHttpError: typeof import("../agents/provider-http-errors.js").createProviderHttpError;
  readProviderJsonResponse: typeof import("../agents/provider-http-errors.js").readProviderJsonResponse;
  readProviderTextResponse: typeof import("../agents/provider-http-errors.js").readProviderTextResponse;
  formatErrorMessage: typeof import("../infra/errors.js").formatErrorMessage;
  warn: typeof import("../globals.js").warn;
  redactSensitiveText: typeof import("../logging/redact.js").redactSensitiveText;
};

export type PluginCapabilityCatalogEntry =
  | PluginCapabilityCatalog
  | ((context: PluginCapabilityCatalogContext) => PluginCapabilityCatalog);

/** Native hosts supply asynchronous capture while preserving the legacy plugin context. */
export type PluginCapabilityCatalogHostContext = PluginCapabilityCatalogContext & {
  isProviderApiKeyConfiguredAsync: typeof import("./provider-auth-availability.js").isProviderApiKeyConfiguredAsync;
  isProviderAuthProfileConfiguredAsync: typeof import("./provider-auth-availability.js").isProviderAuthProfileConfiguredAsync;
  captureWsEventAsync: typeof import("../proxy-capture/runtime.js").captureWsEventAsync;
};

export type PluginCapabilityCatalogHostEntry =
  | PluginCapabilityCatalog
  | ((context: PluginCapabilityCatalogHostContext) => PluginCapabilityCatalog);
