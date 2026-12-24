import type { EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams } from "openclaw/plugin-sdk/agent-harness-runtime";
import { runUtf8CommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";
import type { CodexPreparedInferenceAuthKind } from "./auth-types.js";
import type { CodexAppServerClient } from "./client.js";
import {
  type CodexAppServerRuntimeOptions,
  resolveCodexAppServerStartOptionsForAgent,
} from "./config.js";
import { supportsInferenceEnvironment } from "./inference-environment.js";
import { readProviderBaseUrl, readProviderField } from "./inference-provider-config.js";
import { isCodexAppServerProxyLaunch } from "./launch-args.js";
import {
  INSTALLED_CODEX_PROBE_TIMEOUT_MS,
  resolveManagedCodexAppServerStartOptions,
  resolveManagedCodexNativeCommand,
} from "./managed-binary.js";
import { resolveManagedFallbackStartOptions } from "./managed-fallback.js";
import {
  isJsonObject,
  type CodexConfigReadResponse,
  type CodexConfigRequirementsReadResponse,
  type CodexGetAccountResponse,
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
import { resolveCodexAppServerSpawnEnv } from "./transport-stdio.js";
import type { CodexNativeWebSearchSupport } from "./web-search.js";

export async function supportsCodexCodeModeDiscovery(params: {
  appServer: CodexAppServerRuntimeOptions;
  agentDir: string;
  model: string;
  signal: AbortSignal;
}): Promise<boolean | undefined> {
  const { start, connectionClass } = params.appServer;
  if (
    connectionClass === "remote" ||
    start.transport !== "stdio" ||
    start.commandSource !== "managed" ||
    start.homeScope === "user" ||
    isCodexAppServerProxyLaunch(start.args)
  ) {
    return false;
  }
  try {
    const resolved = await resolveManagedCodexAppServerStartOptions(
      resolveCodexAppServerStartOptionsForAgent({ startOptions: start, agentDir: params.agentDir }),
    );
    let confirmed = true;
    for (const candidate of resolveManagedFallbackStartOptions(resolved)) {
      const command = resolveManagedCodexNativeCommand(candidate.command);
      if (!command) {
        return false;
      }
      const supported = await supportsBundledDiscovery(command, params.model, params.signal).catch(
        () => {
          params.signal.throwIfAborted();
          return undefined;
        },
      );
      if (supported === false) {
        return false;
      }
      confirmed &&= supported === true;
    }
    return confirmed || undefined;
  } catch {
    params.signal.throwIfAborted();
    return undefined;
  }
}

async function supportsBundledDiscovery(command: string, model: string, signal: AbortSignal) {
  const result = await runUtf8CommandWithTimeout([command, "debug", "models", "--bundled"], {
    timeoutMs: INSTALLED_CODEX_PROBE_TIMEOUT_MS,
    signal,
    killProcessTree: true,
  });
  if (result.code !== 0 || result.outputLimitExceeded) {
    return undefined;
  }
  const catalog: unknown = JSON.parse(result.stdout);
  return (
    isJsonObject(catalog) &&
    Array.isArray(catalog.models) &&
    catalog.models.some(
      (entry) =>
        isJsonObject(entry) &&
        entry.slug === model &&
        entry.tool_mode === "code_mode_only" &&
        entry.supports_search_tool === true,
    )
  );
}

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
      const configured = await params.client.request(
        "config/read",
        { includeLayers: false },
        options,
      );
      if ((configured.config.model_provider ?? "openai") !== expectedProvider) {
        return "unknown";
      }
      if (expectedProvider !== "openai") {
        standalone =
          readProviderField(
            configured.config,
            expectedProvider,
            "supports_standalone_web_search",
          ) === true;
        if (!standalone) {
          return "unsupported";
        }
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

export async function usesCodexDirectToolEndpoint(params: {
  endpoints: readonly string[] | undefined;
  requireBundledCatalogFor?: {
    start: CodexAppServerRuntimeOptions["start"];
    client: CodexAppServerClient;
  };
  modelProvider: string | undefined;
  preparedAuthKind?: CodexPreparedInferenceAuthKind;
  cwd: string;
  request: CodexAppServerScopedRequest;
}): Promise<boolean | undefined> {
  if (
    (!params.endpoints?.length && !params.requireBundledCatalogFor) ||
    params.preparedAuthKind === "host-oauth"
  ) {
    return false;
  }
  try {
    const { config, origins } = await params.request<CodexConfigReadResponse>({
      method: "config/read",
      requestParams: { cwd: params.cwd, includeLayers: false },
    });
    const catalog = params.requireBundledCatalogFor;
    const features = isJsonObject(config.features) ? config.features : undefined;
    if (
      catalog &&
      (catalog.client.hasObservedCustomModelCatalog ||
        config.model_catalog_json != null ||
        config.code_mode != null ||
        config.openai_base_url === "" ||
        (config.openai_base_url == null &&
          features?.api_key_model_discovery !== false &&
          (features?.respect_system_proxy === true ||
            !supportsInferenceEnvironment(resolveCodexAppServerSpawnEnv(catalog.start)))) ||
        (config.model_provider != null && config.model_provider !== "openai") ||
        (isJsonObject(config.model_providers) && config.model_providers.openai != null))
    ) {
      return true;
    }
    if (!params.endpoints?.length) {
      return false;
    }
    let provider = config.model_provider ?? "openai";
    if (params.modelProvider && params.modelProvider !== provider) {
      const { requirements } = await params.request<CodexConfigRequirementsReadResponse>({
        method: "configRequirements/read",
      });
      provider =
        requirements === null
          ? params.modelProvider
          : (requirements.modelProvider ?? params.modelProvider);
    }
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
    if (
      provider !== "openai" &&
      (readProviderField(config, provider, "requires_openai_auth") !== true ||
        typeof readProviderField(config, provider, "env_key") === "string" ||
        (!provider.includes(".") &&
          origins?.[`model_providers.${provider}.experimental_bearer_token`] !== undefined))
    ) {
      return true;
    }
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
    return undefined;
  }
}
