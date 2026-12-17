import { discoverOpenAICompatibleLocalModels } from "openclaw/plugin-sdk/provider-setup";
import { LLAMA_SERVER_DISCOVERY_TIMEOUT_MS } from "./defaults.js";
import { resolveLlamaServerEndpoint } from "./endpoint.js";
import {
  mapLlamaServerModel,
  readLlamaServerServingLimit,
  type LlamaServerDiscoveredModel,
} from "./models.js";

export type LlamaServerDiscoveryResult = Awaited<ReturnType<typeof discoverLlamaServer>>;

/** Discovers llama-server models without loading, waking, or unloading them. */
export async function discoverLlamaServer(params: {
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  allowPrivateNetwork?: boolean;
  signal?: AbortSignal;
  useRuntimeDefaults?: boolean;
  captureServingLimits?: boolean;
}) {
  const endpoint = resolveLlamaServerEndpoint(params.baseUrl);
  const models: LlamaServerDiscoveredModel[] = [];
  const request = {
    baseUrl: endpoint.inferenceBaseUrl,
    serverBaseUrl: endpoint.origin,
    allowPrivateNetwork: params.allowPrivateNetwork,
    apiKey: params.apiKey,
    headers: params.headers,
    label: "llama-server",
    healthPath: "/health",
    modelsPathOrder: "server-first",
    routerModelProps: true,
    timeoutMs: LLAMA_SERVER_DISCOVERY_TIMEOUT_MS,
    signal: params.signal,
    rawResult: true,
    onRouterModel({
      model,
      props,
      peers,
    }: {
      model: Record<string, unknown>;
      props?: Record<string, unknown>;
      peers: Record<string, unknown>[];
    }) {
      const mapped = mapLlamaServerModel(model, props, params.useRuntimeDefaults, peers);
      if (mapped) {
        models.push(mapped);
      }
      return mapped && params.captureServingLimits
        ? readLlamaServerServingLimit(model, props, peers)
        : undefined;
    },
  } as const;
  const result = await discoverOpenAICompatibleLocalModels(request);
  if (result.kind !== "success") {
    return { ...result, endpoint };
  }
  return {
    kind: "success" as const,
    endpoint,
    // Older setup helpers return raw rows without running the private router hook.
    models:
      models.length || !result.rows.length
        ? models
        : result.rows.flatMap(({ model, props }) => {
            const mapped = mapLlamaServerModel(model, props, params.useRuntimeDefaults);
            return mapped ? [mapped] : [];
          }),
  };
}
