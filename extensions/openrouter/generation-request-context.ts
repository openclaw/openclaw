import {
  resolveProviderApiKeyHttpRequestConfig,
  sanitizeConfiguredModelProviderRequest,
} from "openclaw/plugin-sdk/provider-http";
import { OPENROUTER_BASE_URL } from "./provider-catalog.js";

export async function resolveOpenRouterGenerationRequestContext(params: {
  req: Parameters<typeof resolveProviderApiKeyHttpRequestConfig>[0]["req"];
  modelId: string;
  capability: "audio" | "image" | "video";
  jsonContentType: boolean;
}) {
  return resolveProviderApiKeyHttpRequestConfig({
    req: params.req,
    modelId: params.modelId,
    missingApiKeyMessage: "OpenRouter API key missing",
    jsonContentType: params.jsonContentType,
    baseUrl: params.req.cfg?.models?.providers?.openrouter?.baseUrl,
    defaultBaseUrl: OPENROUTER_BASE_URL,
    allowPrivateNetwork: false,
    request: sanitizeConfiguredModelProviderRequest(
      params.req.cfg?.models?.providers?.openrouter?.request,
    ),
    provider: "openrouter",
    capability: params.capability,
  });
}
