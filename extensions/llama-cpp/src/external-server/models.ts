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
  chat_template_caps?: Record<string, unknown>;
  chat_template?: unknown;
  chat_template_tool_use?: unknown;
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

// Newer llama-server builds probe the chat template and report `reasoning_effort_levels`: the
// efforts it renders distinctly, lowest first, with aliases collapsed. Efforts it raises on are
// listed separately in `reasoning_effort_rejected` and fail a request with HTTP 400.
function resolveReasoningEffortLevels(props: LlamaServerPropsWire | undefined): string[] {
  const caps = props?.chat_template_caps;
  if (!caps || !Array.isArray(caps.reasoning_effort_levels)) {
    return [];
  }
  const normalize = (values: unknown): string[] =>
    Array.isArray(values)
      ? values.flatMap((value) =>
          typeof value === "string" && value.trim() ? [value.trim().toLowerCase()] : [],
        )
      : [];
  const rejected = new Set(normalize(caps.reasoning_effort_rejected));
  return [...new Set(normalize(caps.reasoning_effort_levels))].filter(
    (level) => !rejected.has(level),
  );
}

// Only infer a binary switch from a direct branch that emits a thinking marker. A variable
// mentioned in a comment, namespace or prompt isn't evidence of a request control.
function hasThinkingSwitch(template: unknown): boolean {
  if (typeof template !== "string" || !template.includes("enable_thinking")) {
    return false;
  }
  let found = false;
  let raw = false;
  const tags = /\{([#%{])/gu;
  for (let tag; (tag = tags.exec(template));) {
    const close = tag[1] === "{" ? "}}" : tag[1] + "}";
    const end = template.indexOf(close, tags.lastIndex);
    if (end < 0) {
      return false;
    }
    const start = tags.lastIndex;
    tags.lastIndex = end + 2;
    if (tag[1] !== "%") {
      continue;
    }
    const statement = template.slice(start, end).replace(/^-|-$/gu, "").trim();
    if (statement === "raw" || statement === "endraw") {
      raw = statement === "raw";
    } else if (!raw) {
      // Accept a template's default for the incoming value, but not a shadowing local.
      if (
        (/^set\s+enable_thinking\b/u.test(statement) &&
          !/^set\s+enable_thinking\s*=\s*enable_thinking\b/u.test(statement)) ||
        (/^(?:macro|for|with)\s/u.test(statement) && /\benable_thinking\b/u.test(statement))
      ) {
        return false;
      }
      if (
        /^(?:if|elif)\s+(?:enable_thinking\s+is\s+defined\s+and\s+)?(?:not\s+)?enable_thinking(?:\s+is\s+(?:true|false))?$/u.test(
          statement,
        )
      ) {
        found ||= /^\s*(?:\{\{-?\s*["'][^"']*)?<(?:\/?think>|\|think\|>)/u.test(
          template.slice(tags.lastIndex),
        );
      }
    }
  }
  return found;
}

export function mapLlamaServerModel(
  row: LlamaServerModelWire,
  props?: LlamaServerPropsWire,
  useRuntimeDefaults = true,
  configuredModelIds?: ReadonlySet<string>,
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
  const binaryThinking =
    !compat.supportsReasoningEffort &&
    !configuredModelIds?.has(id) &&
    hasThinkingSwitch(props?.chat_template) &&
    (props?.chat_template_tool_use === undefined ||
      hasThinkingSwitch(props.chat_template_tool_use));
  const effortLevels =
    compat.supportsReasoningEffort && !configuredModelIds?.has(id)
      ? resolveReasoningEffortLevels(props)
      : [];
  if (effortLevels.length > 0) {
    compat.supportedReasoningEfforts = effortLevels;
    // "none" is the template's own off; OpenClaw already offers that as "off".
    compat.thinkingLevels = [
      "off",
      ...effortLevels.filter((level) => level !== "off" && level !== "none"),
    ];
  }
  if (binaryThinking) {
    compat.thinkingLevels = ["off", "low"];
    compat.defaultThinkingLevel = "off";
    compat.thinkingFormat = "qwen-chat-template";
  }
  return {
    config: {
      id,
      name: id,
      reasoning: compat.supportsReasoningEffort === true || binaryThinking,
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
