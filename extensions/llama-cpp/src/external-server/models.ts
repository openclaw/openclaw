import {
  hasDefaultedInput,
  readLiveModelAudioInputDecision,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import {
  resolveDefaultModelMaxTokens,
  type ModelDefinitionConfig,
  type ModelProviderConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  SELF_HOSTED_DEFAULT_CONTEXT_WINDOW,
  SELF_HOSTED_DEFAULT_COST,
} from "openclaw/plugin-sdk/provider-setup";
import {
  asPositiveSafeInteger,
  normalizeUniqueTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { LLAMA_CPP_SERVER, type LlamaServerIdentity } from "./defaults.js";
import {
  matchesLlamaServerModelEndpoint,
  normalizeLlamaServerProviderConfig,
  resolveLlamaServerEndpoint,
} from "./endpoint.js";

const UNDECLARED_REASONING_EFFORTS = ["minimal", "low", "medium", "high"];

type LlamaServerModelStatus = "unloaded" | "loading" | "loaded" | "sleeping" | "unknown";

type LlamaServerModelWire = Record<string, unknown> & {
  id?: unknown;
  object?: unknown;
  context_length?: unknown;
  context_window?: unknown;
  context_size?: unknown;
  meta?: {
    n_ctx?: unknown;
    n_ctx_train?: unknown;
    n_params?: unknown;
  };
  status?: {
    value?: unknown;
    failed?: unknown;
  };
  architecture?: {
    input_modalities?: unknown;
  };
  input_modalities?: unknown;
  inputModalities?: unknown;
  capabilities?: {
    audio?: unknown;
    audio_input?: unknown;
    audioInput?: unknown;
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
  config: ModelDefinitionConfig;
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

function resolveAudioDecision(
  row: LlamaServerModelWire,
  props: LlamaServerPropsWire | undefined,
): boolean | undefined {
  const audioDecision = readLiveModelAudioInputDecision(row);
  const runtimeAudio = props?.modalities?.audio;
  if (audioDecision === false || runtimeAudio === false) {
    return false;
  }
  return audioDecision ?? (runtimeAudio === true ? true : undefined);
}

function resolveInput(
  row: LlamaServerModelWire,
  props: LlamaServerPropsWire | undefined,
): ModelDefinitionConfig["input"] {
  const advertised = new Set(
    [row.input_modalities, row.inputModalities, row.architecture?.input_modalities]
      .filter(Array.isArray)
      .flat(),
  );
  const supportsImage = advertised.has("image") || props?.modalities?.vision === true;
  const supportsAudio = resolveAudioDecision(row, props) === true;
  const input: ModelDefinitionConfig["input"] = ["text"];
  if (supportsImage) {
    input.push("image");
  }
  if (supportsAudio) {
    input.push("audio");
  }
  return input;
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

// A template can read enable_thinking but then overwrite an explicit
// choice. Only recognize assignments that keep both true and false.
function preservesThinkingChoice(statement: string): boolean {
  const tail = /^set\s+enable_thinking\s*=\s*enable_thinking\b(.*)$/su.exec(statement)?.[1]?.trim();
  if (tail === undefined) {
    return false;
  }
  if (
    !tail ||
    /^if\s+enable_thinking\s+is\s+defined\s+else\s+.+$/su.test(tail) ||
    /^(?:is\s+true|and\s+[Tt]rue|or\s+[Ff]alse)$/u.test(tail)
  ) {
    return true;
  }
  const args = /^\|\s*(?:default|d)\s*\((.*)\)$/su.exec(tail)?.[1];
  if (args === undefined) {
    return false;
  }
  const [fallback, mode, extra] = args.split(",", 3).map((arg) => arg.trim());
  const value = /^(?:default_value\s*=\s*)?([Tt]rue|[Ff]alse|[Nn]one)$/u.exec(fallback ?? "")?.[1];
  if (!value || extra !== undefined) {
    return false;
  }
  // With boolean=true, default() replaces even an explicit false.
  if (mode === undefined || /^(?:boolean\s*=\s*)?[Ff]alse$/u.test(mode)) {
    return true;
  }
  return value.toLowerCase() === "false" && /^(?:boolean\s*=\s*)?[Tt]rue$/u.test(mode);
}

type TemplateBlock = "scope" | "other" | "unset" | "on" | "off";

function trackOffValue(
  statement: string,
  blocks: TemplateBlock[],
  offValues: Map<string, string>,
): boolean {
  const [, keyword = "", rest = ""] = /^(\w+)\s*(.*)$/su.exec(statement) ?? [];
  const block = blocks.at(-1);
  if (keyword === "if") {
    blocks.push(
      rest === "enable_thinking" ? "on" : rest === "enable_thinking is none" ? "unset" : "other",
    );
    const [, name, value] = /^(\w+)\s*==\s*(["'][^"']*["'])$/u.exec(rest) ?? [];
    return name !== undefined && !blocks.includes("scope") && offValues.get(name) === value;
  }
  if (keyword === "elif") {
    blocks[blocks.length - 1] = block === "unset" && rest === "enable_thinking" ? "on" : "other";
  } else if (keyword === "else") {
    blocks[blocks.length - 1] = block === "on" ? "off" : "other";
  } else if (keyword.startsWith("end")) {
    blocks.pop();
  } else if (/^(?:set|for|macro|with|call|filter|generation)$/u.test(keyword)) {
    const assigned = keyword === "set" && rest.includes("=");
    for (const name of (assigned ? rest.slice(0, rest.indexOf("=")) : rest).match(/\w+/gu) ?? []) {
      offValues.delete(name);
    }
    const [, name, value] = /^(\w+)\s*=\s*(["'][^"']*["'])$/u.exec(rest) ?? [];
    if (!assigned) {
      blocks.push("scope");
    } else if (name && value && blocks.length === 1 && block === "off") {
      offValues.set(name, value);
    }
  }
  return false;
}

function hasThinkingSwitch(template: unknown, forEfforts = false): boolean {
  if (typeof template !== "string" || !template.includes("enable_thinking")) {
    return false;
  }
  let found = false;
  let raw = false;
  const blocks: TemplateBlock[] = [];
  const offValues = new Map<string, string>();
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
      if (
        (/^set\s+enable_thinking\b/u.test(statement) && !preservesThinkingChoice(statement)) ||
        (/^(?:macro|for|with)\s/u.test(statement) && /\benable_thinking\b/u.test(statement))
      ) {
        return false;
      }
      const closesThinking = trackOffValue(statement, blocks, offValues);
      found ||=
        forEfforts &&
        closesThinking &&
        /^\s*(?:\{\{-?\s*["'][^"'<]*)?<\/think>/u.test(template.slice(tags.lastIndex));
      if (
        /^(?:if|elif)\s+(?:enable_thinking\s+is\s+defined\s+and\s+)?(?:not\s+)?enable_thinking(?:\s+is\s+(?:true|false))?$/u.test(
          statement,
        )
      ) {
        found ||=
          !(forEfforts && blocks.includes("scope")) &&
          /^\s*(?:\{\{-?\s*["'][^"']*)?<(?:\/?think>|\|think\|>)/u.test(
            template.slice(tags.lastIndex),
          );
      }
    }
  }
  return found;
}

function resolveReasoningEfforts(props: LlamaServerPropsWire | undefined): string[] | undefined {
  const caps = props?.chat_template_caps;
  const honored = normalizeUniqueTrimmedStringList(caps?.reasoning_effort_levels);
  const known = new Set([
    ...honored,
    ...normalizeUniqueTrimmedStringList(caps?.reasoning_effort_rejected),
  ]);
  const efforts = honored.filter((effort) => effort !== "none");
  if (
    efforts.length === 0 ||
    props?.chat_template_tool_use !== undefined ||
    !UNDECLARED_REASONING_EFFORTS.every((effort) => known.has(effort))
  ) {
    return undefined;
  }
  return !known.has("none") && hasThinkingSwitch(props?.chat_template, true)
    ? ["none", ...efforts]
    : efforts;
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

export function isLlamaServerCatalogModel(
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
  configuredModelIds?: ReadonlySet<string>,
  peers?: readonly LlamaServerModelWire[],
): LlamaServerDiscoveredModel | null {
  if (!isLlamaServerCatalogModel(row)) {
    return null;
  }
  const id = row.id.trim();
  const status = normalizeStatus(row.status?.value);
  const failed = row.status?.failed === true;
  // Generic discovery can withhold a top-level count when another row uses
  // llama-server metadata. Compare the original peers using both representations.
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
  const binaryThinking =
    !compat.supportsReasoningEffort &&
    !configuredModelIds?.has(id) &&
    hasThinkingSwitch(props?.chat_template) &&
    (props?.chat_template_tool_use === undefined ||
      hasThinkingSwitch(props.chat_template_tool_use));
  const reasoningEfforts = compat.supportsReasoningEffort
    ? resolveReasoningEfforts(props)
    : undefined;
  if (reasoningEfforts) {
    compat.supportedReasoningEfforts = reasoningEfforts;
  }
  if (binaryThinking) {
    compat.thinkingLevels = ["off", "low"];
    compat.defaultThinkingLevel = "off";
    compat.thinkingFormat = "qwen-chat-template";
  }
  const audioDecision = resolveAudioDecision(row, props);
  return {
    config: {
      id,
      name: id,
      ...(parameterCount !== undefined ? { parameterCount } : {}),
      reasoning: compat.supportsReasoningEffort === true || binaryThinking,
      input: resolveInput(row, props),
      ...(audioDecision === false ? { inference: { chat: true, audioInput: false } } : {}),
      cost: { ...SELF_HOSTED_DEFAULT_COST },
      contextWindow,
      contextTokens,
      maxTokens: resolveMaxTokens(
        props,
        contextTokens ?? contextWindow ?? SELF_HOSTED_DEFAULT_CONTEXT_WINDOW,
      ),
      compat,
    },
    status,
    failed,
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
      matchesLlamaServerModelEndpoint(configured.baseUrl, baseUrl);
    if (!discovered || !matchesRoute) {
      return configured;
    }
    const deniedAudio =
      discovered.inference?.chat === false || discovered.inference?.audioInput === false;
    const baseInput = hasDefaultedInput(configured)
      ? discovered.input
      : (configured.input ?? discovered.input);
    const filteredInput = baseInput.filter((modality) => modality !== "audio");
    const mergedInput: ModelDefinitionConfig["input"] = deniedAudio
      ? filteredInput.length > 0
        ? filteredInput
        : ["text"]
      : baseInput;
    const mergedInference: ModelDefinitionConfig["inference"] = deniedAudio
      ? {
          ...configured.inference,
          ...discovered.inference,
          chat: discovered.inference?.chat !== false && configured.inference?.chat !== false,
          ...(discovered.inference?.chat === false ? {} : { audioInput: false }),
        }
      : discovered.input.includes("audio") && configured.inference?.audioInput === false
        ? (() => {
            const { audioInput: _staleAudioInput, ...rest } = configured.inference;
            return rest.chat && rest.chatEvidence === undefined && rest.decision === undefined
              ? undefined
              : rest;
          })()
        : (configured.inference ?? discovered.inference);
    const discoveredCompat = { ...discovered.compat };
    if (
      configured.thinkingLevelMap !== undefined ||
      configured.compat?.thinkingFormat !== undefined ||
      configured.compat?.reasoningEffortMap !== undefined
    ) {
      delete discoveredCompat.supportedReasoningEfforts;
    }
    const merged = Object.assign({}, discovered, configured, {
      input: mergedInput,
      contextWindow: configured.contextWindow ?? discovered.contextWindow,
      contextTokens: configured.contextTokens ?? discovered.contextTokens,
      compat: { ...discoveredCompat, ...configured.compat },
    });
    if (mergedInference) {
      merged.inference = mergedInference;
    } else {
      delete merged.inference;
    }
    return merged;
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
