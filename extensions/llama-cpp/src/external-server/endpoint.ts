import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { LLAMA_SERVER_DEFAULT_ORIGIN } from "./defaults.js";

function parseLlamaServerUrl(configured: string) {
  const parsed = new URL(
    /^[a-z][a-z\d+.-]*:\/\//iu.test(configured) ? configured : `http://${configured}`,
  );
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TypeError(`Unsupported llama-server protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new TypeError("llama-server base URL must not contain credentials");
  }
  return parsed;
}

export function matchesLlamaServerModelEndpoint(
  modelBaseUrl: string | undefined,
  inferenceBaseUrl: string,
) {
  const override = modelBaseUrl?.trim();
  if (!override) {
    return true;
  }
  // Model overrides go straight to the client. Only provider setup adds /v1
  // and removes query parameters, so those differences must keep routes apart.
  const url = parseLlamaServerUrl(override);
  url.pathname = url.pathname.replace(/\/+$/u, "");
  return url.href === inferenceBaseUrl;
}

/** Resolves the server origin and its OpenAI-compatible `/v1` inference base. */
export function resolveLlamaServerEndpoint(configuredBaseUrl?: string) {
  const configured = configuredBaseUrl?.trim() || LLAMA_SERVER_DEFAULT_ORIGIN;
  const parsed = parseLlamaServerUrl(configured);
  const pathname = parsed.pathname.replace(/\/+$/u, "").replace(/\/v1$/iu, "");
  parsed.pathname = pathname || "/";
  parsed.search = "";
  parsed.hash = "";
  const origin = parsed.toString().replace(/\/$/u, "");
  return {
    origin,
    inferenceBaseUrl: `${origin}/v1`,
  };
}

/** Canonicalizes persisted provider config for the shared OpenAI transport. */
export function normalizeLlamaServerProviderConfig(
  provider: ModelProviderConfig,
): ModelProviderConfig {
  const endpoint = resolveLlamaServerEndpoint(provider.baseUrl);
  const request = provider.request ?? {};
  const normalizedRequest =
    typeof request.allowPrivateNetwork === "boolean"
      ? request
      : { ...request, allowPrivateNetwork: true };
  return {
    ...provider,
    baseUrl: endpoint.inferenceBaseUrl,
    api: "openai-completions",
    request: normalizedRequest,
  };
}
