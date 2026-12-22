import {
  resolveDefaultModelMaxTokens,
  type ModelDefinitionConfig,
  type ModelProviderConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  SELF_HOSTED_DEFAULT_CONTEXT_WINDOW,
  SELF_HOSTED_DEFAULT_COST,
} from "openclaw/plugin-sdk/provider-setup";
import { asPositiveSafeInteger } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  matchesLlamaServerModelEndpoint,
  normalizeLlamaServerProviderConfig,
  resolveLlamaServerEndpoint,
} from "./endpoint.js";

type LlamaServerModelStatus =
  | "unloaded"
  | "loading"
  | "loaded"
  | "sleeping"
  | "downloading"
  | "unknown";

type LlamaServerModelWire = Record<string, unknown> & {
  id?: unknown;
  object?: unknown;
  context_length?: unknown;
  context_window?: unknown;
  context_size?: unknown;
  meta?: { n_ctx?: unknown; n_ctx_train?: unknown; n_params?: unknown };
  status?: {
    value?: unknown;
    failed?: unknown;
  };
  architecture?: {
    input_modalities?: unknown;
  };
};

type LlamaServerPropsWire = Record<string, unknown> & {
  n_ctx?: unknown;
  default_generation_settings?: {
    n_ctx?: unknown;
    params?: {
      max_tokens?: unknown;
      n_predict?: unknown;
    };
  };
  chat_template_caps?: Record<string, unknown>;
  modalities?: Record<string, unknown>;
};

export type LlamaServerDiscoveredModel = {
  config: ModelDefinitionConfig & { input: Array<"text" | "image"> };
  status: LlamaServerModelStatus;
  failed: boolean;
};

function normalizeStatus(value: unknown): LlamaServerModelStatus {
  switch (value) {
    case "unloaded":
    case "loading":
    case "loaded":
    case "sleeping":
    case "downloading":
      return value;
    default:
      return "unknown";
  }
}

function resolveMaxTokens(props: LlamaServerPropsWire | undefined, contextWindow: number): number {
  const params = props?.default_generation_settings?.params;
  const advertised =
    asPositiveSafeInteger(params?.max_tokens) ?? asPositiveSafeInteger(params?.n_predict);
  return Math.min(advertised ?? resolveDefaultModelMaxTokens(contextWindow), contextWindow);
}

function resolveInput(
  row: LlamaServerModelWire,
  props: LlamaServerPropsWire | undefined,
): Array<"text" | "image"> {
  const advertised = row.architecture?.input_modalities;
  const supportsImage =
    (Array.isArray(advertised) && advertised.includes("image")) ||
    props?.modalities?.vision === true;
  return supportsImage ? ["text", "image"] : ["text"];
}

function buildCompat(
  props: LlamaServerPropsWire | undefined,
  useRuntimeDefaults: boolean,
): NonNullable<ModelDefinitionConfig["compat"]> {
  const caps = props?.chat_template_caps;
  return {
    // Code Mode can add tools after provider normalization. Carry the server's
    // grammar requirements through to the final request serializer.
    toolSchemaProfile: "llamacpp",
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort: caps?.supports_reasoning_effort === true,
    supportsTemperature: true,
    supportsUsageInStreaming: true,
    ...(typeof caps?.supports_tool_calls === "boolean" || useRuntimeDefaults
      ? { supportsTools: caps?.supports_tool_calls === true }
      : {}),
    supportsStrictMode: false,
    supportsJsonSchemaResponseFormat: true,
    requiresStringContent: caps?.supports_typed_content !== true,
    maxTokensField: "max_tokens",
  };
}

function hasLlamaServerRuntime(row: LlamaServerModelWire) {
  const status = normalizeStatus(row.status?.value);
  const hasRuntime = !row.status || status === "loaded" || status === "sleeping";
  return row.status?.failed !== true && hasRuntime;
}

function readLlamaServerParameterCount(row: LlamaServerModelWire) {
  return hasLlamaServerRuntime(row)
    ? (asPositiveSafeInteger(row.meta?.n_params) ?? asPositiveSafeInteger(row.parameterCount))
    : undefined;
}

function isLlamaServerCatalogModel(
  row: LlamaServerModelWire,
): row is LlamaServerModelWire & { id: string } {
  return (
    typeof row.id === "string" &&
    Boolean(row.id.trim()) &&
    (row.object === undefined || row.object === "model") &&
    row.status?.value !== "downloading" &&
    row.status?.value !== "incomplete"
  );
}

// A server can expose both per-slot capacity and a tighter compatible API limit.
export function readLlamaServerServingLimit(
  row: LlamaServerModelWire,
  props?: LlamaServerPropsWire,
  peers?: readonly LlamaServerModelWire[],
) {
  const slot =
    asPositiveSafeInteger(props?.default_generation_settings?.n_ctx) ??
    asPositiveSafeInteger(props?.n_ctx);
  let limit = Infinity;
  // Props describe the active slot. Only use listing metadata for ready
  // rows without props, taking the tighter cap across equivalent chat rows.
  for (const peer of peers ?? [row]) {
    if (hasLlamaServerRuntime(peer)) {
      limit = Math.min(
        limit,
        asPositiveSafeInteger(peer.max_model_len) ?? Infinity,
        slot ?? asPositiveSafeInteger(peer.meta?.n_ctx) ?? Infinity,
      );
    }
  }
  return Number.isFinite(limit) ? limit : undefined;
}

export function mapLlamaServerModel(
  row: LlamaServerModelWire,
  props?: LlamaServerPropsWire,
  useRuntimeDefaults = true,
  peers?: readonly LlamaServerModelWire[],
): LlamaServerDiscoveredModel | null {
  if (!isLlamaServerCatalogModel(row)) {
    return null;
  }
  const id = row.id.trim();
  const count = readLlamaServerParameterCount(peers?.[0] ?? row);
  const parameterCount = peers?.some((peer) => readLlamaServerParameterCount(peer) !== count)
    ? undefined
    : count;
  const nativeContextWindow =
    asPositiveSafeInteger(row.context_length) ??
    asPositiveSafeInteger(row.meta?.n_ctx_train) ??
    asPositiveSafeInteger(row.context_window) ??
    asPositiveSafeInteger(row.context_size);
  const runtimeContextWindow = readLlamaServerServingLimit(row, props, peers);
  const contextWindow =
    nativeContextWindow ??
    runtimeContextWindow ??
    (useRuntimeDefaults ? SELF_HOSTED_DEFAULT_CONTEXT_WINDOW : undefined);
  const contextTokens =
    runtimeContextWindow ?? (nativeContextWindow === undefined ? contextWindow : undefined);
  const compat = buildCompat(props, useRuntimeDefaults);
  return {
    config: {
      id,
      name: id,
      ...(parameterCount !== undefined ? { parameterCount } : {}),
      reasoning: compat.supportsReasoningEffort === true,
      input: resolveInput(row, props),
      cost: { ...SELF_HOSTED_DEFAULT_COST },
      contextWindow,
      contextTokens,
      maxTokens: resolveMaxTokens(
        props,
        Math.min(contextWindow ?? SELF_HOSTED_DEFAULT_CONTEXT_WINDOW, contextTokens ?? Infinity),
      ),
      compat,
    },
    status: normalizeStatus(row.status?.value),
    failed: row.status?.failed === true,
  };
}

export function buildLlamaServerProviderConfig(params: {
  configured?: ModelProviderConfig;
  discoveredModels: readonly LlamaServerDiscoveredModel[];
}): ModelProviderConfig {
  const baseUrl = resolveLlamaServerEndpoint(params.configured?.baseUrl).inferenceBaseUrl;
  const discoveredById = new Map(params.discoveredModels.map(({ config }) => [config.id, config]));
  const models = (params.configured?.models ?? []).map((configured) => {
    const discovered = discoveredById.get(configured.id);
    discoveredById.delete(configured.id);
    const matchesRoute =
      (!configured.api || configured.api === "openai-completions") &&
      matchesLlamaServerModelEndpoint(configured.baseUrl, baseUrl);
    return discovered && matchesRoute
      ? Object.assign({}, discovered, configured, {
          contextWindow: configured.contextWindow ?? discovered.contextWindow,
          contextTokens: configured.contextTokens ?? discovered.contextTokens,
          compat: { ...discovered.compat, ...configured.compat },
        })
      : configured;
  });
  models.push(...discoveredById.values());
  return normalizeLlamaServerProviderConfig({
    ...params.configured,
    baseUrl,
    models,
  });
}
