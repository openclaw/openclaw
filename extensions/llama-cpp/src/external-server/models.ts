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
import { LLAMA_CPP_SERVER, type LlamaServerIdentity } from "./defaults.js";
import { normalizeLlamaServerProviderConfig, resolveLlamaServerEndpoint } from "./endpoint.js";

type LlamaServerModelStatus = "unloaded" | "loading" | "loaded" | "sleeping" | "unknown";

type LlamaServerModelWire = Record<string, unknown> & {
  id?: unknown;
  object?: unknown;
  context_length?: unknown;
  meta?: {
    n_ctx?: unknown;
    n_ctx_train?: unknown;
  };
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
  chat_template?: unknown;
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

export function mapLlamaServerModel(
  row: LlamaServerModelWire,
  props?: LlamaServerPropsWire,
  useRuntimeDefaults = true,
): LlamaServerDiscoveredModel | null {
  const id = typeof row.id === "string" ? row.id.trim() : "";
  if (!id || (row.object !== undefined && row.object !== "model")) {
    return null;
  }
  // The router lists unfinished downloads so its UI can resume them. They cannot serve requests.
  if (row.status?.value === "downloading" || row.status?.value === "incomplete") {
    return null;
  }
  const nativeContextWindow =
    asPositiveSafeInteger(row.context_length) ?? asPositiveSafeInteger(row.meta?.n_ctx_train);
  const runtimeContextWindow =
    asPositiveSafeInteger(props?.default_generation_settings?.n_ctx) ??
    asPositiveSafeInteger(props?.n_ctx) ??
    asPositiveSafeInteger(row.meta?.n_ctx);
  // Setup must not turn an unverified runtime fallback into an authored override.
  const contextWindow =
    nativeContextWindow ??
    runtimeContextWindow ??
    (useRuntimeDefaults ? SELF_HOSTED_DEFAULT_CONTEXT_WINDOW : undefined);
  // Cold router rows report native capacity, not the loaded server's effective cap.
  const contextTokens =
    runtimeContextWindow ?? (nativeContextWindow === undefined ? contextWindow : undefined);
  const compat = buildCompat(props, useRuntimeDefaults);
  // The off level sends chat_template_kwargs.enable_thinking, so a template that reads it can
  // switch reasoning without supporting reasoning_effort. Template-local fields with the same name
  // (ns.enable_thinking, namespace(enable_thinking=true)) ignore that argument.
  const templateTogglesThinking =
    typeof props?.chat_template === "string" &&
    /(?<![\w.])enable_thinking\b(?!\s*=(?!=))/u.test(props.chat_template);
  return {
    config: {
      id,
      name: id,
      reasoning: compat.supportsReasoningEffort === true || templateTogglesThinking,
      input: resolveInput(row, props),
      cost: { ...SELF_HOSTED_DEFAULT_COST },
      contextWindow,
      contextTokens,
      maxTokens: resolveMaxTokens(
        props,
        contextTokens ?? contextWindow ?? SELF_HOSTED_DEFAULT_CONTEXT_WINDOW,
      ),
      compat,
    },
    status: normalizeStatus(row.status?.value),
    failed: row.status?.failed === true,
  };
}

export function buildLlamaServerProviderConfig(params: {
  server?: LlamaServerIdentity;
  configured?: ModelProviderConfig;
  discoveredModels: readonly LlamaServerDiscoveredModel[];
}): ModelProviderConfig {
  const baseUrl = resolveLlamaServerEndpoint(
    params.configured?.baseUrl,
    params.server ?? LLAMA_CPP_SERVER,
  ).inferenceBaseUrl;
  const discoveredById = new Map(params.discoveredModels.map(({ config }) => [config.id, config]));
  const models = (params.configured?.models ?? []).map((configured) => {
    const discovered = discoveredById.get(configured.id);
    discoveredById.delete(configured.id);
    const matchesRoute =
      (!configured.api || configured.api === "openai-completions") &&
      resolveLlamaServerEndpoint(configured.baseUrl?.trim() || baseUrl).inferenceBaseUrl ===
        baseUrl;
    return discovered && matchesRoute
      ? Object.assign({}, discovered, configured, {
          contextWindow: configured.contextWindow ?? discovered.contextWindow,
          contextTokens: configured.contextTokens ?? discovered.contextTokens,
          compat: { ...discovered.compat, ...configured.compat },
        })
      : configured;
  });
  models.push(...discoveredById.values());
  return normalizeLlamaServerProviderConfig(
    {
      ...params.configured,
      baseUrl,
      models,
    },
    params.server ?? LLAMA_CPP_SERVER,
  );
}
