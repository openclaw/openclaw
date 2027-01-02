import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { LLAMA_CPP_SERVER, type LlamaServerIdentity } from "./defaults.js";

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

export function resolveLlamaServerEndpoint(
  configuredBaseUrl?: string,
  server: LlamaServerIdentity = LLAMA_CPP_SERVER,
) {
  const configured = configuredBaseUrl?.trim() || server.defaultOrigin;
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

export function normalizeLlamaServerProviderConfig(
  provider: ModelProviderConfig,
  server: LlamaServerIdentity = LLAMA_CPP_SERVER,
): ModelProviderConfig {
  const endpoint = resolveLlamaServerEndpoint(provider.baseUrl, server);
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
