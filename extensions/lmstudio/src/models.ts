import {
  resolveDefaultModelMaxTokens,
  type ModelDefinitionConfig,
  type ModelProviderConfig,
  type ProviderPlugin,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  SELF_HOSTED_DEFAULT_CONTEXT_WINDOW,
  SELF_HOSTED_DEFAULT_COST,
} from "openclaw/plugin-sdk/provider-setup";
import {
  asPositiveSafeInteger,
  normalizeOptionalLowercaseString,
  normalizeTrimmedStringList,
  normalizeUniqueTrimmedStringList,
  uniqueStrings,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  LMSTUDIO_DEFAULT_BASE_URL,
  LMSTUDIO_DEFAULT_LOAD_CONTEXT_LENGTH,
  LMSTUDIO_PROVIDER_ID,
} from "./defaults.js";
import {
  buildLmstudioReasoningEffortMap,
  LMSTUDIO_OPENAI_COMPAT_ENABLED_REASONING_EFFORTS,
  LMSTUDIO_OPENAI_COMPAT_REASONING_EFFORTS,
} from "./model-reasoning.js";

type LmstudioModelInstance = {
  id?: string;
  config?: { context_length?: number } | null;
};

export type LmstudioModelWire = {
  type?: "llm" | "embedding";
  key?: string;
  display_name?: string;
  params_string?: string | null;
  max_context_length?: number;
  format?: "gguf" | "mlx" | null;
  variants?: unknown;
  selected_variant?: unknown;
  capabilities?: {
    vision?: boolean;
    trained_for_tool_use?: boolean;
    reasoning?: LmstudioReasoningCapabilityWire;
  };
  loaded_instances?: Array<LmstudioModelInstance | null>;
};

type LmstudioReasoningCapabilityWire = {
  allowed_options?: unknown;
  default?: unknown;
};

function normalizeReasoningOptions(value: unknown): string[] {
  return uniqueStrings(normalizeTrimmedStringList(value).map((option) => option.toLowerCase()));
}

function isLmstudioBinaryReasoningOptions(allowedOptions: readonly string[]): boolean {
  return (
    allowedOptions.some((option) => option === "on") &&
    allowedOptions.every((option) => option === "on" || option === "off")
  );
}

function resolveLmstudioTransportReasoningEfforts(allowedOptions: readonly string[]): string[] {
  if (isLmstudioBinaryReasoningOptions(allowedOptions)) {
    return allowedOptions.includes("off")
      ? [...LMSTUDIO_OPENAI_COMPAT_REASONING_EFFORTS]
      : [...LMSTUDIO_OPENAI_COMPAT_ENABLED_REASONING_EFFORTS];
  }
  return uniqueStrings(
    allowedOptions
      .map((option) => (option === "off" ? "none" : option))
      .filter((option) => option !== "on"),
  );
}

export function resolveLmstudioReasoningCompat(
  entry: Pick<LmstudioModelWire, "capabilities">,
): ModelDefinitionConfig["compat"] | undefined {
  const supportedReasoningEfforts = resolveLmstudioTransportReasoningEfforts(
    normalizeReasoningOptions(entry.capabilities?.reasoning?.allowed_options),
  );
  if (!supportedReasoningEfforts.some((option) => option !== "none")) {
    return undefined;
  }
  return {
    supportsReasoningEffort: true,
    supportedReasoningEfforts,
    reasoningEffortMap: buildLmstudioReasoningEffortMap(supportedReasoningEfforts),
  };
}

export function resolveLmstudioReasoningCapability(
  entry: Pick<LmstudioModelWire, "capabilities">,
): boolean {
  const reasoning = entry.capabilities?.reasoning;
  if (reasoning === undefined || reasoning === null) {
    return false;
  }
  const allowedOptions = normalizeReasoningOptions(reasoning.allowed_options);
  if (allowedOptions.length > 0) {
    return allowedOptions.some((option) => option !== "off");
  }
  const defaultOption = normalizeOptionalLowercaseString(reasoning.default);
  return defaultOption !== undefined && defaultOption !== "off";
}

export function resolveLoadedContextWindow(
  entry: Pick<LmstudioModelWire, "loaded_instances">,
): number | null {
  const loadedInstances = Array.isArray(entry.loaded_instances) ? entry.loaded_instances : [];
  let contextWindow: number | null = null;
  for (const instance of loadedInstances) {
    const normalized = asPositiveSafeInteger(instance?.config?.context_length);
    if (normalized === undefined) {
      continue;
    }
    contextWindow = contextWindow === null ? normalized : Math.max(contextWindow, normalized);
  }
  return contextWindow;
}

type LmstudioListedModel = {
  model: LmstudioModelWire;
  instance?: LmstudioModelInstance;
};

// Resolve identity and instance metadata from the same task. A shared quantization
// variant must never borrow a loaded instance or context window from another task.
export function resolveLmstudioListedModel(params: {
  modelKey: string;
  models: LmstudioModelWire[];
  modelType?: LmstudioModelWire["type"];
}): LmstudioListedModel | undefined {
  const modelKey = params.modelKey.trim();
  if (!modelKey) {
    return undefined;
  }
  const normalized = modelKey.toLowerCase();
  let match: LmstudioListedModel | undefined;
  let incompatible = false;
  for (const entry of params.models) {
    const key = entry.key?.trim();
    if (!key) {
      continue;
    }
    const exact = key === modelKey;
    // A literal model key wins regardless of listing order. Only variants
    // are case-insensitive; an instance ID can name a specific context budget.
    const instance =
      !exact && !match?.instance
        ? entry.loaded_instances?.find(
            (item) => typeof item?.id === "string" && item.id.trim() === modelKey,
          )
        : undefined;
    if (!exact && !instance && (match || !matchesLmstudioVariant(entry, normalized))) {
      continue;
    }
    if (params.modelType && entry.type && entry.type !== params.modelType) {
      incompatible = true;
      continue;
    }
    if (exact) {
      return { model: entry };
    }
    match = { model: entry, instance: instance ?? undefined };
  }
  // Preserve unlisted keys for JIT loading, but skip preload for known mismatches.
  if (!match && incompatible) {
    throw new Error(`LM Studio model does not support ${params.modelType} inference`);
  }
  return match;
}

function matchesLmstudioVariant(entry: LmstudioModelWire, normalized: string): boolean {
  return (
    (typeof entry.selected_variant === "string" &&
      entry.selected_variant.trim().toLowerCase() === normalized) ||
    normalizeUniqueTrimmedStringList(entry.variants).some(
      (value) => value.toLowerCase() === normalized,
    )
  );
}

function normalizeUrlPath(pathname: string): string {
  return pathname
    .replace(/\/+$/, "")
    .replace(/\/api\/v1$/i, "")
    .replace(/\/v1$/i, "");
}

function normalizeConfiguredReasoningEffortMap(
  value: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!value) {
    return undefined;
  }
  const normalized = Object.fromEntries(
    Object.entries(value).flatMap(([key, mapped]) => {
      const normalizedKey = key.trim();
      const normalizedValue = mapped.trim();
      return normalizedKey && normalizedValue ? [[normalizedKey, normalizedValue] as const] : [];
    }),
  );
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeLmstudioConfiguredCompat(
  value: ModelDefinitionConfig["compat"],
): ModelDefinitionConfig["compat"] {
  if (!value) {
    return undefined;
  }
  const { supportedReasoningEfforts, reasoningEffortMap, ...compat } = value;
  const normalizedEfforts = normalizeReasoningOptions(supportedReasoningEfforts);
  const normalizedMap = normalizeConfiguredReasoningEffortMap(reasoningEffortMap);
  return {
    ...compat,
    ...(normalizedEfforts.length > 0 ? { supportedReasoningEfforts: normalizedEfforts } : {}),
    ...(normalizedMap ? { reasoningEffortMap: normalizedMap } : {}),
  };
}

export function toFetchableLmstudioBaseUrl(value: string): string {
  if (
    /^https?:\/\//i.test(value) ||
    !(
      /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|[a-z0-9.-]+\.[a-z]{2,}|[^/\s?#]+:\d+)(?:[/?#].*)?$/i.test(
        value,
      ) && !value.startsWith("/")
    )
  ) {
    return value;
  }
  return `http://${value}`;
}

export function resolveLmstudioServerBase(configuredBaseUrl?: string): string {
  const configured = configuredBaseUrl?.trim();
  const resolved = configured || LMSTUDIO_DEFAULT_BASE_URL;
  const fetchableBaseUrl = toFetchableLmstudioBaseUrl(resolved);
  const parsed = URL.parse(fetchableBaseUrl);
  if (parsed && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
    const pathname = normalizeUrlPath(parsed.pathname);
    parsed.pathname = pathname.length > 0 ? pathname : "/";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, "");
  }
  const normalized = normalizeUrlPath(resolved.replace(/\/+$/, ""));
  return normalized.length > 0 ? normalized : LMSTUDIO_DEFAULT_BASE_URL;
}

export function resolveLmstudioInferenceBase(configuredBaseUrl?: string): string {
  const serverBase = resolveLmstudioServerBase(configuredBaseUrl);
  return `${serverBase}/v1`;
}

export function normalizeLmstudioProviderConfig(
  provider: ModelProviderConfig,
): ModelProviderConfig {
  const configuredBaseUrl = typeof provider.baseUrl === "string" ? provider.baseUrl.trim() : "";
  if (!configuredBaseUrl) {
    return provider;
  }
  const normalizedBaseUrl = resolveLmstudioInferenceBase(configuredBaseUrl);
  const request =
    provider.request && typeof provider.request === "object" && !Array.isArray(provider.request)
      ? provider.request
      : undefined;
  const requestWithPrivateNetworkDefault =
    typeof request?.allowPrivateNetwork === "boolean"
      ? request
      : {
          ...request,
          allowPrivateNetwork: true,
        };
  if (
    normalizedBaseUrl === provider.baseUrl &&
    requestWithPrivateNetworkDefault === provider.request
  ) {
    return provider;
  }
  return {
    ...provider,
    baseUrl: normalizedBaseUrl,
    request: requestWithPrivateNetworkDefault,
  };
}

export function normalizeLmstudioConfiguredCatalogEntries(
  models: readonly ModelDefinitionConfig[] = [],
) {
  return models.flatMap((entry) => {
    const id = entry.id.trim();
    if (!id) {
      return [];
    }
    const parameterCount = asPositiveSafeInteger(entry.parameterCount);
    const input = entry.input?.filter((item) => item === "text" || item === "image");
    return [
      {
        provider: LMSTUDIO_PROVIDER_ID,
        id,
        name: entry.name?.trim() ? entry.name : id,
        ...(parameterCount !== undefined ? { parameterCount } : {}),
        contextWindow: asPositiveSafeInteger(entry.contextWindow),
        contextTokens: asPositiveSafeInteger(entry.contextTokens),
        reasoning: entry.reasoning,
        input: input && input.length > 0 ? input : undefined,
        compat: {
          ...normalizeLmstudioConfiguredCompat(entry.compat),
          supportsUsageInStreaming: true,
        },
      },
    ];
  });
}

export function buildLmstudioModelName(model: {
  displayName: string;
  format: "gguf" | "mlx" | null;
  vision: boolean;
  trainedForToolUse: boolean;
  loaded: boolean;
}): string {
  const tags: string[] = [];
  if (model.format === "mlx") {
    tags.push("MLX");
  } else if (model.format === "gguf") {
    tags.push("GGUF");
  }
  if (model.vision) {
    tags.push("vision");
  }
  if (model.trainedForToolUse) {
    tags.push("tool-use");
  }
  if (model.loaded) {
    tags.push("loaded");
  }
  if (tags.length === 0) {
    return model.displayName;
  }
  return `${model.displayName} (${tags.join(", ")})`;
}

export type LmstudioModelBase = {
  id: string;
  displayName: string;
  format: "gguf" | "mlx" | null;
  vision: boolean;
  trainedForToolUse: boolean;
  loaded: boolean;
  reasoning: boolean;
  input: Array<"text" | "image">;
  cost: ModelDefinitionConfig["cost"];
  compat?: ModelDefinitionConfig["compat"];
  contextWindow: number;
  contextTokens: number;
  maxTokens: number;
};

export function mapLmstudioWireEntry(entry: LmstudioModelWire): LmstudioModelBase | null {
  if (entry.type !== "llm") {
    return null;
  }
  const id = entry.key?.trim() ?? "";
  if (!id) {
    return null;
  }
  const loadedContextWindow = resolveLoadedContextWindow(entry);
  const advertisedContextWindow = asPositiveSafeInteger(entry.max_context_length) ?? null;
  const contextWindow = advertisedContextWindow ?? SELF_HOSTED_DEFAULT_CONTEXT_WINDOW;
  const contextTokens =
    loadedContextWindow ?? Math.min(contextWindow, LMSTUDIO_DEFAULT_LOAD_CONTEXT_LENGTH);
  const rawDisplayName = entry.display_name?.trim();
  const reasoningCompat = resolveLmstudioReasoningCompat(entry);
  const trainedForToolUse = entry.capabilities?.trained_for_tool_use;
  const compat =
    trainedForToolUse === true
      ? { ...reasoningCompat, supportsTools: trainedForToolUse }
      : reasoningCompat;
  return {
    id,
    displayName: rawDisplayName || id,
    format: entry.format ?? null,
    vision: entry.capabilities?.vision === true,
    trainedForToolUse: entry.capabilities?.trained_for_tool_use === true,
    loaded: loadedContextWindow !== null,
    reasoning: resolveLmstudioReasoningCapability(entry),
    input: entry.capabilities?.vision ? ["text", "image"] : ["text"],
    cost: SELF_HOSTED_DEFAULT_COST,
    compat,
    contextWindow,
    contextTokens,
    maxTokens: resolveDefaultModelMaxTokens(contextTokens),
  };
}

export function mapLmstudioWireModelsToConfig(
  models: LmstudioModelWire[],
): ModelDefinitionConfig[] {
  return mapLmstudioWireModels(models, "config");
}

function parseLmstudioParameterCount(value: unknown): number | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  // The v1 list reports total size first. In "26B-A4B", 4B is only the
  // active subset. A model key or a file size cannot supply this value.
  const match = /^(\d+(?:\.\d+)?) *([KMBT])(?:-A(\d+(?:\.\d+)?)([KMBT]))?$/i.exec(value.trim());
  if (!match?.[1] || !match[2]) {
    return undefined;
  }
  const count = (size: string, unit: string) =>
    asPositiveSafeInteger(
      Math.round(Number(size) * 1000 ** ("KMBT".indexOf(unit.toUpperCase()) + 1)),
    );
  const total = count(match[1], match[2]);
  if (total !== undefined && match[3] && match[4]) {
    const active = count(match[3], match[4]);
    if (active === undefined || active > total) {
      return undefined;
    }
  }
  return total;
}

export function mapLmstudioWireModels(
  models: LmstudioModelWire[],
  mode: "config" | "runtime",
): ModelDefinitionConfig[] {
  return models
    .map((entry): ModelDefinitionConfig | null => {
      const base = mapLmstudioWireEntry(entry);
      if (!base) {
        return null;
      }
      const parameterCount =
        mode === "runtime" ? parseLmstudioParameterCount(entry.params_string) : undefined;
      return {
        id: base.id,
        ...(parameterCount !== undefined ? { parameterCount } : {}),
        name: mode === "runtime" ? buildLmstudioModelName(base) : base.displayName,
        reasoning: base.reasoning,
        input: base.input,
        cost: base.cost,
        ...(mode === "runtime"
          ? { compat: { ...base.compat, supportsUsageInStreaming: true } }
          : base.compat
            ? { compat: base.compat }
            : {}),
        contextWindow: base.contextWindow,
        contextTokens: base.contextTokens,
        maxTokens: base.maxTokens,
      };
    })
    .filter((entry): entry is ModelDefinitionConfig => entry !== null);
}

export function normalizeLmstudioModelKey(modelId: string): string {
  const trimmed = modelId.trim();
  if (trimmed.toLowerCase().startsWith("lmstudio/")) {
    return trimmed.slice("lmstudio/".length).trim();
  }
  return trimmed;
}

export const getUnlistedLmstudioConfiguredModelIds: NonNullable<
  NonNullable<ProviderPlugin["catalog"]>["getUnlistedConfiguredModelIds"]
> = (catalog, configuredModels) => {
  const modelIds = new Set(catalog.modelIds);
  const aliases = new Set(catalog.aliases?.map((alias) => alias.toLowerCase()));
  return configuredModels
    .filter((model) => {
      if (
        model.provider !== "lmstudio" ||
        (model.baseUrl &&
          resolveLmstudioServerBase(model.baseUrl) !== resolveLmstudioServerBase(catalog.baseUrl))
      ) {
        return false;
      }
      const modelKey = normalizeLmstudioModelKey(model.modelId);
      return !modelIds.has(modelKey) && !aliases.has(modelKey.toLowerCase());
    })
    .map((model) => model.modelId);
};
