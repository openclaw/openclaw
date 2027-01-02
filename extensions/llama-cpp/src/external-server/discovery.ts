import os from "node:os";
import path from "node:path";
import { buildOpenAICompatibleLiveModels } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { discoverOpenAICompatibleLocalModels } from "openclaw/plugin-sdk/provider-setup";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  LLAMA_CPP_SERVER,
  LLAMA_SERVER_DISCOVERY_TIMEOUT_MS,
  type LlamaServerIdentity,
} from "./defaults.js";
import { resolveLlamaServerEndpoint } from "./endpoint.js";
import {
  isLlamaServerCatalogModel,
  mapLlamaServerModel,
  readLlamaServerServingLimit,
} from "./models.js";
import { verifyLlamaServerReasoningEfforts } from "./reasoning-efforts.js";

export type LlamaServerDiscoveryResult = Awaited<ReturnType<typeof discoverLlamaServer>>;

export async function discoverLlamaServer(params: {
  server?: LlamaServerIdentity;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  allowPrivateNetwork?: boolean;
  signal?: AbortSignal;
  useRuntimeDefaults?: boolean;
  requireAppListener?: boolean;
  captureServingLimits?: boolean;
  availabilityOnly?: boolean;
  configuredModels?: readonly { id: string }[];
  reasoningEffortTimeoutMs?: number;
}) {
  const endpoint = resolveLlamaServerEndpoint(params.baseUrl, params.server ?? LLAMA_CPP_SERVER);
  const preset =
    process.platform === "win32"
      ? path.join(os.homedir(), ".llama", "model-context-presets.ini")
      : path.join(os.homedir(), "Library", "Application Support", "Llama", "models.ini");
  const result = await discoverOpenAICompatibleLocalModels({
    ...(params.requireAppListener
      ? { localListenerArgument: { flag: "--models-preset", value: preset } }
      : {}),
    baseUrl: endpoint.inferenceBaseUrl,
    serverBaseUrl: endpoint.origin,
    allowPrivateNetwork: params.allowPrivateNetwork,
    apiKey: params.apiKey,
    headers: params.headers,
    label: "llama-server",
    healthPath: "/health",
    modelsPathOrder: "server-first",
    routerModelProps: true,
    isCatalogModel: isLlamaServerCatalogModel,
    discoverRuntimeContext: !params.availabilityOnly,
    timeoutMs: LLAMA_SERVER_DISCOVERY_TIMEOUT_MS,
    signal: params.signal,
    captureServingLimits: params.captureServingLimits,
    onDiscoveryResult(listing) {
      // Publish the per-slot runtime budget separately from authored ceilings.
      if (params.captureServingLimits && listing.kind === "success") {
        for (const row of listing.catalogRows) {
          row.servingTokens = readLlamaServerServingLimit(row.model, row.props, row.peers);
        }
      }
    },
    rawResult: true,
  });
  if (result.kind !== "success") {
    return { ...result, endpoint };
  }
  if (params.requireAppListener && result.matchedLocalListener !== true) {
    return {
      kind: "unreachable" as const,
      endpoint,
      error: new Error("Llama app listener was not identified"),
    };
  }
  if (params.availabilityOnly) {
    return result.health === "ready"
      ? { kind: "success" as const, endpoint, models: [] }
      : { kind: "unreachable" as const, endpoint, error: new Error("Llama is not ready") };
  }
  const reasoningEfforts =
    params.reasoningEffortTimeoutMs !== undefined
      ? await verifyLlamaServerReasoningEfforts(result.catalogRows, {
          origin: endpoint.origin,
          apiKey: params.apiKey,
          headers: params.headers,
          allowPrivateNetwork: params.allowPrivateNetwork,
          signal: params.signal,
          timeoutMs: params.reasoningEffortTimeoutMs,
        })
      : undefined;
  const catalog = buildOpenAICompatibleLiveModels(
    result.catalogRows.map(({ model }) => model),
    { baseUrl: endpoint.inferenceBaseUrl, models: [] },
  );
  const catalogById = new Map(catalog.map((model) => [model.id, model]));
  const configuredModelIds = new Set(params.configuredModels?.map(({ id }) => id));
  // Preserve download progress for setup before filtering out unusable models.
  const statuses = result.matchedLocalListener
    ? new Set(result.rows.map(({ model }) => asOptionalRecord(model.status)?.value))
    : undefined;
  const download = (["downloading", "incomplete"] as const).find((state) => statuses?.has(state));
  return {
    kind: "success" as const,
    endpoint,
    ...(result.matchedLocalListener && result.health === "ready"
      ? { readyApp: true as const }
      : {}),
    ...(result.matchedLocalListener && result.health === "loading"
      ? { appLoading: true as const }
      : {}),
    ...(download ? { download } : {}),
    models: result.catalogRows.flatMap(({ model, props, peers }) => {
      const mapped = mapLlamaServerModel(
        model,
        props,
        params.useRuntimeDefaults,
        configuredModelIds,
        peers,
      );
      const entry = mapped && catalogById.get(mapped.config.id);
      if (!mapped || !entry) {
        return [];
      }
      const supportedReasoningEfforts = reasoningEfforts?.get(model);
      if (supportedReasoningEfforts) {
        mapped.config.compat = { ...mapped.config.compat, supportedReasoningEfforts };
      }
      if (result.matchedLocalListener && entry.name) {
        mapped.config.name = entry.name;
      }
      if (entry.inference) {
        if (!entry.inference.chat) {
          mapped.config.inference = entry.inference;
          mapped.config.input = mapped.config.input.filter((modality) => modality !== "audio");
          if (mapped.config.input.length === 0) {
            mapped.config.input = ["text"];
          }
        } else {
          mapped.config.inference =
            mapped.config.inference?.audioInput === false &&
            entry.inference.audioInput === undefined
              ? { ...entry.inference, audioInput: false }
              : entry.inference;
        }
      }
      return [mapped];
    }),
  };
}
