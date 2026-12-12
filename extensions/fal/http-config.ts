import type { AuthProfileStore, OpenClawConfig } from "openclaw/plugin-sdk/provider-auth";
import { resolveApiKeyForProvider } from "openclaw/plugin-sdk/provider-auth-runtime";
import {
  resolveProviderHttpRequestConfig,
  sanitizeConfiguredModelProviderRequest,
  type ProviderRequestCapability,
} from "openclaw/plugin-sdk/provider-http";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";

const DEFAULT_FAL_BASE_URL = "https://fal.run";

export async function resolveFalHttpRequestConfig(params: {
  req: {
    cfg?: OpenClawConfig;
    agentDir?: string;
    authStore?: AuthProfileStore;
  };
  capability: ProviderRequestCapability;
}) {
  const auth = await resolveApiKeyForProvider({
    provider: "fal",
    cfg: params.req.cfg,
    agentDir: params.req.agentDir,
    store: params.req.authStore,
  });
  if (!auth.apiKey) {
    throw new Error("fal API key missing");
  }

  const provider = params.req.cfg?.models?.providers?.fal;
  const authHeaders = { Authorization: `Key ${auth.apiKey}` };
  const http = resolveProviderHttpRequestConfig({
    baseUrl: normalizeOptionalString(provider?.baseUrl),
    defaultBaseUrl: DEFAULT_FAL_BASE_URL,
    providerHeaders: provider?.headers,
    request: sanitizeConfiguredModelProviderRequest(provider?.request),
    // Configured relay URLs retain the same strict SSRF policy as public fal endpoints.
    allowPrivateNetwork: false,
    defaultHeaders: {
      ...authHeaders,
      "Content-Type": "application/json",
    },
    provider: "fal",
    capability: params.capability,
    transport: "http",
  });
  return { ...http, authHeaders };
}
