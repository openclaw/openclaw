import type { EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { CodexPreparedInferenceAuthKind } from "./auth-types.js";
import type { CodexAppServerClient } from "./client.js";
import type { CodexAppServerRuntimeOptions } from "./config.js";
import { readProviderBaseUrl, readProviderField } from "./inference-provider-config.js";
import type {
  CodexConfigReadResponse,
  CodexConfigRequirementsReadResponse,
  CodexGetAccountResponse,
} from "./protocol.js";
import type { CodexAppServerScopedRequest } from "./request.js";
import { CODEX_RESPONSES_OAUTH_PROVIDER } from "./responses-oauth.js";
import {
  CodexAppServerLocalRequestCancellationError,
  CodexAppServerScopedRequestRejectedError,
} from "./rpc-error.js";
import {
  releaseCodexProbeClient,
  type CodexAppServerClientOptions,
  type CodexAppServerClientFactory,
} from "./shared-client.js";
import type { CodexNativeWebSearchSupport } from "./web-search.js";

function resolveOverriddenProviderWebSearchSupport(
  modelProviderOverride: string | undefined,
): CodexNativeWebSearchSupport | undefined {
  const provider = modelProviderOverride?.trim().toLowerCase();
  if (!provider) {
    return undefined;
  }
  return provider === "openai" ? "supported" : undefined;
}

export async function resolveCodexProviderWebSearchSupportForClient(params: {
  client: CodexAppServerClient;
  timeoutMs: number;
  modelProviderOverride: string | undefined;
  expectedNativeModelProvider?: string;
  signal: AbortSignal;
}): Promise<CodexNativeWebSearchSupport> {
  const overrideSupport = resolveOverriddenProviderWebSearchSupport(params.modelProviderOverride);
  if (overrideSupport) {
    return overrideSupport;
  }
  try {
    const options = { timeoutMs: params.timeoutMs, signal: params.signal };
    const expectedProvider =
      params.modelProviderOverride?.trim() || params.expectedNativeModelProvider;
    let standalone = false;
    if (expectedProvider) {
      // The capability RPC describes the configured provider, not a persisted thread.
      const configured = await params.client.request(
        "config/read",
        { includeLayers: false },
        options,
      );
      if (expectedProvider !== "openai") {
        standalone =
          readProviderField(
            configured.config,
            expectedProvider,
            "supports_standalone_web_search",
          ) === true;
        // A declared native provider answers for itself even when the daemon's default
        // is another provider; "unknown" would keep every turn on a transient thread.
        if (!standalone && readProviderField(configured.config, expectedProvider, "base_url")) {
          return "unsupported";
        }
      }
      if ((configured.config.model_provider ?? "openai") !== expectedProvider) {
        return "unknown";
      }
      if (!standalone && expectedProvider !== "openai") {
        return "unsupported";
      }
    }
    const response = await params.client.request("modelProvider/capabilities/read", {}, options);
    return response.webSearch ? (standalone ? "standalone" : "supported") : "unsupported";
  } catch {
    return "unknown";
  }
}

export async function resolveCodexProviderWebSearchSupport(params: {
  clientFactory: CodexAppServerClientFactory;
  callerOwnedClient?: boolean;
  appServer: CodexAppServerRuntimeOptions;
  authProfileId: string | null | undefined;
  preparedAuth?: CodexAppServerClientOptions["preparedAuth"];
  agentDir: string;
  config: EmbeddedRunAttemptParams["config"] | undefined;
  modelProviderOverride: string | undefined;
  expectedNativeModelProvider?: string;
  signal: AbortSignal;
}): Promise<CodexNativeWebSearchSupport> {
  const overrideSupport = resolveOverriddenProviderWebSearchSupport(params.modelProviderOverride);
  if (overrideSupport) {
    // Never serialize the prewarmed app-server startup behind a capability
    // probe whose answer is already fixed by the selected thread provider.
    return overrideSupport;
  }
  let client: CodexAppServerClient | undefined;
  try {
    client = await params.clientFactory({
      startOptions: params.appServer.start,
      ...(params.preparedAuth
        ? { preparedAuth: params.preparedAuth }
        : { authProfileId: params.authProfileId }),
      agentDir: params.agentDir,
      config: params.config,
      timeoutMs: params.appServer.requestTimeoutMs,
    });
    return await resolveCodexProviderWebSearchSupportForClient({
      client,
      timeoutMs: params.appServer.requestTimeoutMs,
      modelProviderOverride: params.modelProviderOverride,
      expectedNativeModelProvider: params.expectedNativeModelProvider,
      signal: params.signal,
    });
  } catch {
    return "unknown";
  } finally {
    if (client) {
      await releaseCodexProbeClient(client, params.clientFactory, params.callerOwnedClient);
    }
  }
}

/** Opt in by the native inference base URL, never the model slug or app-server transport URL. */
export async function usesCodexDirectToolEndpoint(params: {
  endpoints: readonly string[] | undefined;
  modelProvider: string | undefined;
  preparedAuthKind?: CodexPreparedInferenceAuthKind;
  cwd: string;
  request: CodexAppServerScopedRequest;
}): Promise<boolean> {
  if (!params.endpoints?.length || params.preparedAuthKind === "host-oauth") {
    return false;
  }
  try {
    const { config, origins } = await params.request<CodexConfigReadResponse>({
      method: "config/read",
      requestParams: { cwd: params.cwd, includeLayers: false },
    });
    let provider = config.model_provider ?? "openai";
    if (params.modelProvider && params.modelProvider !== provider) {
      // config/read already contains the required provider table. Only a conflicting thread
      // selection needs disambiguation: Codex gives a managed provider pin precedence over it.
      const { requirements } = await params.request<CodexConfigRequirementsReadResponse>({
        method: "configRequirements/read",
      });
      provider =
        requirements === null
          ? params.modelProvider
          : (requirements.modelProvider ?? params.modelProvider);
    }
    // Codex supplies these OSS providers itself and ignores model_providers.*.base_url for them.
    if (
      typeof provider !== "string" ||
      provider === CODEX_RESPONSES_OAUTH_PROVIDER ||
      provider === "lmstudio" ||
      provider === "ollama"
    ) {
      return false;
    }
    const url = readProviderBaseUrl(config, provider);
    if (
      typeof url !== "string" ||
      !params.endpoints.some((endpoint) => endpoint.replace(/\/+$/, "") === url.replace(/\/+$/, ""))
    ) {
      return false;
    }
    // Native provider bearers take precedence even when sign-in is required. Check the env
    // variable's name or the inline token's origin, never either credential. Origins omit
    // managed replacements and cannot distinguish dots in a provider ID from nested fields.
    if (
      provider !== "openai" &&
      (readProviderField(config, provider, "requires_openai_auth") !== true ||
        typeof readProviderField(config, provider, "env_key") === "string" ||
        (!provider.includes(".") &&
          origins?.[`model_providers.${provider}.experimental_bearer_token`] !== undefined))
    ) {
      return true;
    }
    // Without a known provider bearer, use the selected login, not the daemon default.
    // An auth-independent daemon default reports no account even after a successful login.
    if (params.preparedAuthKind !== undefined) {
      return params.preparedAuthKind === "apiKey";
    }
    const account = await params.request<CodexGetAccountResponse>({
      method: "account/read",
      requestParams: { refreshToken: false },
    });
    return account.requiresOpenaiAuth && account.account?.type === "apiKey";
  } catch (error) {
    if (
      error instanceof CodexAppServerScopedRequestRejectedError ||
      (error instanceof CodexAppServerLocalRequestCancellationError && error.reason === "aborted")
    ) {
      throw error;
    }
    // Unknown endpoint/auth must preserve the existing native tool surface.
    return false;
  }
}
