import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { XAI_BASE_URL } from "./model-definitions.js";
import {
  resolveXaiReasoningEfforts,
  XAI_GROK_5_BETA,
  XAI_GROK_5_SUBSCRIPTION_WINDOW,
} from "./model-id.js";
import { isXaiProviderId } from "./provider-id.js";

export const XAI_GROK_OAUTH_BASE_URL = "https://cli-chat-proxy.grok.com/v1";

export function isXaiGrokProxyBaseUrl(baseUrl: string | undefined): boolean {
  return URL.parse(baseUrl ?? "")?.href.replace(/\/+$/u, "") === XAI_GROK_OAUTH_BASE_URL;
}

export function resolveXaiBundledModelForRoute(
  model: ModelDefinitionConfig,
  baseUrl: string,
): ModelDefinitionConfig {
  if (model.id !== XAI_GROK_5_BETA || !isXaiGrokProxyBaseUrl(baseUrl)) {
    return model;
  }
  const contextWindow = XAI_GROK_5_SUBSCRIPTION_WINDOW;
  const efforts = resolveXaiReasoningEfforts(model.id, undefined, contextWindow);
  return {
    ...model,
    contextWindow,
    compat: { ...model.compat, thinkingLevels: efforts, supportedReasoningEfforts: efforts },
  };
}

function resolveHostname(value: string): string | undefined {
  return URL.parse(value)?.hostname.toLowerCase();
}

function isXaiNativeEndpoint(baseUrl: unknown): boolean {
  const host = typeof baseUrl === "string" ? resolveHostname(baseUrl) : undefined;
  return host === "api.x.ai" || host === "api.grok.com";
}

export function supportsXaiPromptCacheKey(params: { api?: unknown; baseUrl?: unknown }): boolean {
  const baseUrl = normalizeOptionalString(params.baseUrl) ?? XAI_BASE_URL;
  return (
    (params.api === "openai-responses" || params.api === "openai-completions") &&
    (isXaiNativeEndpoint(baseUrl) ||
      (params.api === "openai-responses" && resolveHostname(baseUrl) === "cli-chat-proxy.grok.com"))
  );
}

export function resolveXaiTransport(params: {
  provider: string;
  api?: unknown;
  baseUrl?: unknown;
}): { api: "openai-responses"; baseUrl?: string } | undefined {
  const hasDefaultXaiRoute =
    isXaiProviderId(params.provider) && !normalizeOptionalString(params.baseUrl);
  const useResponses =
    params.api === "openai-responses"
      ? hasDefaultXaiRoute
      : params.api === "openai-completions" &&
        (isXaiNativeEndpoint(params.baseUrl) || hasDefaultXaiRoute);
  if (!useResponses) {
    return undefined;
  }
  return {
    api: "openai-responses",
    baseUrl:
      normalizeOptionalString(params.baseUrl) ??
      (isXaiProviderId(params.provider) ? XAI_BASE_URL : undefined),
  };
}
