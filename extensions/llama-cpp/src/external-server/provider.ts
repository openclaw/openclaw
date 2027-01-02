import type {
  ProviderCatalogContext,
  ProviderCatalogResult,
  ProviderPrepareDynamicModelContext,
  ProviderRuntimeModel,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  LiveModelCatalogHttpError,
  runLiveProviderCatalog,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import {
  hasLlamaServerAuthorizationHeader,
  resolveLlamaServerRequestApiKey,
} from "./auth-policy.js";
import { resolveLlamaServerProviderHeaders, resolveLlamaServerRuntimeApiKey } from "./auth.js";
import {
  LLAMA_APP_SERVER,
  LLAMA_CPP_SERVER,
  LLAMA_SERVER_DISCOVERY_TIMEOUT_MS,
  type LlamaServerIdentity,
} from "./defaults.js";
import { discoverLlamaServer } from "./discovery.js";
import { resolveLlamaServerEndpoint } from "./endpoint.js";
import { buildLlamaServerProviderConfig } from "./models.js";

export async function discoverLlamaServerProvider(
  ctx: ProviderCatalogContext,
  server: LlamaServerIdentity = LLAMA_CPP_SERVER,
): Promise<ProviderCatalogResult> {
  const configured = ctx.config.models?.providers?.[server.id];
  const auth = ctx.resolveProviderApiKey(server.id);
  const headers = await resolveLlamaServerProviderHeaders({
    server,
    config: ctx.config,
    env: ctx.env,
    headers: configured?.headers,
  });
  const apiKey = hasLlamaServerAuthorizationHeader(headers)
    ? undefined
    : resolveLlamaServerRequestApiKey(server, auth.discoveryApiKey ?? auth.apiKey);
  return await runLiveProviderCatalog({
    providerId: server.id,
    profileId: apiKey ? auth.profileId : undefined,
    run: async () => {
      const discovery = await discoverLlamaServer({
        server,
        signal: ctx.signal,
        captureServingLimits: true,
        useRuntimeDefaults: false,
        reasoningEffortTimeoutMs: Math.min(
          (configured?.timeoutSeconds ?? 2.5) * 1_000,
          LLAMA_SERVER_DISCOVERY_TIMEOUT_MS,
        ),
        configuredModels: configured?.models,
        baseUrl: configured?.baseUrl,
        requireAppListener: server.id === LLAMA_APP_SERVER.id && !configured,
        apiKey,
        headers,
        allowPrivateNetwork: configured?.request?.allowPrivateNetwork,
      });
      if (discovery.kind !== "success") {
        if (!configured && !apiKey && !headers) {
          return null;
        }
        throw discovery.kind === "http-error"
          ? new LiveModelCatalogHttpError(server.id, discovery.status)
          : discovery.error;
      }
      return {
        provider: buildLlamaServerProviderConfig({
          server,
          configured,
          discoveredModels: discovery.models,
        }),
      };
    },
  });
}

export async function prepareLlamaServerDynamicModel(
  ctx: ProviderPrepareDynamicModelContext,
  server: LlamaServerIdentity = LLAMA_CPP_SERVER,
): Promise<ProviderRuntimeModel | undefined> {
  const apiKey = await resolveLlamaServerRuntimeApiKey({
    server,
    config: ctx.config,
    agentDir: ctx.agentDir,
    profileId: ctx.authProfileId,
  });
  const headers = await resolveLlamaServerProviderHeaders({
    server,
    config: ctx.config,
    env: process.env,
    headers: ctx.providerConfig?.headers,
  });
  const discovery = await discoverLlamaServer({
    server,
    baseUrl: ctx.providerConfig?.baseUrl,
    configuredModels: ctx.config?.models?.providers?.[server.id]?.models,
    apiKey: hasLlamaServerAuthorizationHeader(headers) ? undefined : apiKey,
    headers,
    allowPrivateNetwork: ctx.providerConfig?.request?.allowPrivateNetwork,
  });
  const model =
    discovery.kind === "success"
      ? discovery.models.find((entry) => entry.config.id === ctx.modelId)
      : undefined;
  if (!model) {
    return undefined;
  }
  const route = {
    api: ctx.providerConfig?.api ?? ("openai-completions" as const),
    baseUrl: resolveLlamaServerEndpoint(ctx.providerConfig?.baseUrl, server).inferenceBaseUrl,
  };
  const modalities =
    model.config.inference?.chat === false || model.config.inference?.audioInput === false
      ? model.config.input.filter((entry) => entry !== "audio")
      : model.config.input;
  return {
    ...model.config,
    ...route,
    provider: server.id,
    [Symbol.for("openclaw.internal.endpoint-input.v1")]: {
      ...route,
      modalities,
    },
    input: model.config.input.filter(
      (entry): entry is "text" | "image" => entry === "text" || entry === "image",
    ),
  };
}
