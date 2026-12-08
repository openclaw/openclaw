import { normalizeUpstreamModelPricing } from "@openclaw/model-catalog-core/model-catalog-pricing";
import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { commonPrefixLength } from "@openclaw/normalization-core/string-normalization";
import { resolveDefaultModelMaxTokens } from "../agents/defaults.js";
import { modelTransportRoutesMatch } from "../agents/model-compat-catalog.js";
import { asBoolean } from "../utils/boolean.js";
import { readParsedField } from "../utils/string-readers.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "./provider-model-shared.js";

export type UpstreamProviderCatalogModel = Record<string, unknown> & {
  id: string;
  limit: Record<string, unknown> & { context: number; output: number };
};

export type UpstreamProviderCatalog = {
  id: string;
  api?: string;
  npm?: string;
  models: Record<string, UpstreamProviderCatalogModel>;
};

export type ProjectedUpstreamProviderCatalogModel = ModelDefinitionConfig & {
  provider: string;
  api: NonNullable<ModelDefinitionConfig["api"]>;
  baseUrl: string;
  input: Array<"text" | "image">;
};

export function readLiveModelCatalogId(row: unknown): string | undefined {
  const record = asOptionalRecord(row);
  if (record?.object !== undefined && record.object !== "model") {
    return undefined;
  }
  return readLiveModelCatalogStringField(record, "id");
}

export function readOpenAICompatibleLiveModelId(row: unknown): string | undefined {
  return readLiveModelCatalogStringField(row, ["id", "model", "model_name", "modelName"]);
}

export function readLiveModelCatalogStringField(
  row: unknown,
  keys: string | readonly string[],
): string | undefined {
  const record = asOptionalRecord(row);
  return record && readParsedField(record, keys, normalizeOptionalString);
}

export function readLiveModelCatalogBooleanField(
  row: unknown,
  keys: string | readonly string[],
): boolean | undefined {
  const record = asOptionalRecord(row);
  return record && readParsedField(record, keys, asBoolean);
}

export function readLiveModelCatalogPositiveSafeIntegerField(
  row: unknown,
  keys: string | readonly string[],
): number | undefined {
  const record = asOptionalRecord(row);
  return record && readParsedField(record, keys, asPositiveSafeInteger);
}

export function isUpstreamProviderCatalogModel(
  value: unknown,
): value is UpstreamProviderCatalogModel {
  const model = asOptionalRecord(value);
  const limits = asOptionalRecord(model?.limit);
  return Boolean(
    readLiveModelCatalogStringField(model, "id") &&
    readLiveModelCatalogPositiveSafeIntegerField(limits, "context") &&
    readLiveModelCatalogPositiveSafeIntegerField(limits, "output"),
  );
}

function readLiveModelPositiveIntegerFromRecords(
  records: readonly (Record<string, unknown> | undefined)[],
  keys: readonly string[],
): number | undefined {
  for (const record of records) {
    const value = readLiveModelCatalogPositiveSafeIntegerField(record, keys);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function readLiveModelStringArray(
  records: readonly (Record<string, unknown> | undefined)[],
  keys: readonly string[],
): string[] {
  for (const record of records) {
    for (const key of keys) {
      const value = record?.[key];
      if (Array.isArray(value)) {
        const strings = value
          .filter((entry): entry is string => typeof entry === "string")
          .map((entry) => entry.trim().toLowerCase())
          .filter(Boolean);
        if (strings.length > 0) {
          return strings;
        }
      }
    }
  }
  return [];
}

function isSafeLiveModelId(value: string): boolean {
  if (!value || value.length > 512) {
    return false;
  }
  for (const char of value) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (codePoint <= 0x20 || codePoint === 0x7f) {
      return false;
    }
  }
  return true;
}

// Weak evidence only: a listed ID without capability fields that names a non-text family is
// unlikely chat, never declared non-chat: a name alone must not block a listed chat model.
const NON_TEXT_MODEL_ID_PATTERN =
  /(?:^|[/_:.-])(?:embed(?:ding)?|rerank(?:er)?|whisper|transcri(?:be|ption)|tts|speech|realtime|moderation|guard|(?:audio|image|video)(?!-text-to-text)|dall-e|flux|sdxl|stable-diffusion|imagen|veo|sora|babbage|davinci|gpt-3[.]5-turbo-instruct)(?:$|[/_:.-])/i;

// Provider-declared model kinds: `type` (Together, Venice, Vercel, models.dev), LiteLLM `mode`,
// Hugging Face `pipeline_tag`, oMLX/NVIDIA `model_type`, DeepInfra `metadata.tags` and the
// Ollama `capabilities` list. Explicit non-chat values (LiteLLM `completion`, `embedding`, ...)
// decide on their own. Together's `language` is also its completions type but means chat on
// Vercel, so it is neither here; the listing-level pass in buildOpenAICompatibleLiveModels demotes
// it. Ollama's `completion` capability means chat and is caught by the endpoint check first.
const CHAT_MODEL_KIND =
  /^(?:chat|text|llm|vlm|text-generation|(?:image|audio|video)-text-to-text)$/;
const NON_CHAT_MODEL_KIND =
  /(?:^|[_-])(?:embed(?:dings?)?|rerank(?:er|ing)?|image|video|audio|speech|tts|stt|asr|transcri(?:be|ption)|music|inpaint|upscale|realtime|moderation|decisions?|evaluation|ocr|search|completion)(?:$|[_-])/;

function readLiveModelKinds(record: Record<string, unknown> | undefined): Map<string, string[]> {
  const kinds = new Map<string, string[]>();
  for (const field of ["type", "task", "model_type", "modelType", "pipeline_tag", "mode"]) {
    const value = readLiveModelCatalogStringField(record, field)?.toLowerCase();
    if (value) {
      kinds.set(field, [value]);
    }
  }
  const tags = readLiveModelStringArray([asOptionalRecord(record?.metadata)], ["tags"]);
  if (tags.length > 0) {
    kinds.set("metadata.tags", tags);
  }
  const capabilities = readLiveModelStringArray([record], ["capabilities"]);
  if (capabilities.length > 0) {
    kinds.set("capabilities", capabilities);
  }
  return kinds;
}

export function readLiveModelChatCapability(row: unknown): boolean | undefined {
  const record = asOptionalRecord(row);
  if (!record) {
    return undefined;
  }
  const nestedRecords = [
    asOptionalRecord(record.capabilities),
    asOptionalRecord(record.architecture),
    asOptionalRecord(record.top_provider),
    asOptionalRecord(record.model_info),
  ];
  const outputModalities = readLiveModelStringArray(
    [record, asOptionalRecord(record.modalities), ...nestedRecords],
    ["output_modalities", "outputModalities", "output"],
  );
  if (outputModalities.length > 0 && !outputModalities.includes("text")) {
    return false;
  }
  const kinds = [...readLiveModelKinds(record).values()].flat();
  const chatKind = kinds.some((kind) => CHAT_MODEL_KIND.test(kind));
  const capabilityStrings = readLiveModelStringArray(
    [record, ...nestedRecords],
    ["capabilities", "features", "endpoints", "supported_endpoints"],
  );
  const chatEndpoint = capabilityStrings.some((value) =>
    /(?:^|[./:])(?:chat|responses?|generate|completions?)(?:$|[./:])|(?:^|[./:_-])(?:chat[-_]completions?|completions?[-_]chat|text[-_]generation)(?:$|[./:_-])/.test(
      value,
    ),
  );
  // A declared non-chat kind beats text output: embedding and reranking rows list `text`.
  if (!chatKind && !chatEndpoint && kinds.some((kind) => NON_CHAT_MODEL_KIND.test(kind))) {
    return false;
  }
  const explicitChatCapability = readLiveModelCatalogBooleanField(nestedRecords[0], [
    "completion_chat",
    "chat_completion",
    "chatCompletion",
    "chat",
    "completion",
  ]);
  if (explicitChatCapability !== undefined) {
    return explicitChatCapability;
  }
  if (
    chatKind ||
    chatEndpoint ||
    outputModalities.includes("text") ||
    capabilityStrings.includes("text")
  ) {
    return true;
  }
  // Explicit non-chat endpoints take precedence over model-name guesses. A
  // generic feature such as "tools" alone does not describe the output kind.
  if (capabilityStrings.some((value) => NON_TEXT_MODEL_ID_PATTERN.test(value))) {
    return false;
  }
  return undefined;
}

function findLiveModelTemplate(
  modelId: string,
  models: readonly ModelDefinitionConfig[],
): ModelDefinitionConfig | undefined {
  const normalizedId = modelId.toLowerCase();
  let best: ModelDefinitionConfig | undefined;
  let bestScore = 0;
  for (const model of models) {
    const score = commonPrefixLength(normalizedId, model.id.toLowerCase());
    if (score > bestScore) {
      best = model;
      bestScore = score;
    }
  }
  return bestScore >= 4 ? best : undefined;
}

function inferLiveModelReasoning(modelId: string): boolean {
  return /(?:^|[/_:.-])(?:reason(?:er|ing)?|thinking|deepseek-r1|o[134](?:-mini)?|gpt-5)(?:$|[/_:.-])/i.test(
    modelId,
  );
}

function readLiveModelContextWindow(
  records: readonly (Record<string, unknown> | undefined)[],
): number | undefined {
  return readLiveModelPositiveIntegerFromRecords(records, [
    "context_window",
    "contextWindow",
    "context_length",
    "contextLength",
    "context_size",
    "contextSize",
    "max_context_length",
    "maxModelLen",
    "max_model_len",
    // Anthropic names the context window by its input side. Appended so a
    // provider already matching an earlier key keeps its current value.
    "max_input_tokens",
    "maxInputTokens",
  ]);
}

/** Chat stays true, so readers that predate `chatEvidence` keep treating the row as chat. */
const UNLIKELY_CHAT_INFERENCE = { chat: true, chatEvidence: "unlikely" } as const;

function buildOpenAICompatibleLiveModel(
  row: unknown,
  fallback: ModelProviderConfig,
  acceptUnknownModel:
    | ((params: { id: string; record: Record<string, unknown> }) => boolean)
    | undefined,
  otherKindInChatListing: boolean,
  unknownModelChatEvidence: "unlikely" | undefined,
  metadataPolicy: "account" | "configured" | undefined,
): ModelDefinitionConfig | undefined {
  const record = asOptionalRecord(row);
  const id = readOpenAICompatibleLiveModelId(record);
  if (!record || !id || !isSafeLiveModelId(id)) {
    return undefined;
  }
  if (readLiveModelCatalogBooleanField(record, ["active", "enabled", "available"]) === false) {
    return undefined;
  }
  if (readLiveModelCatalogBooleanField(record, ["archived", "deprecated"]) === true) {
    return undefined;
  }
  // Retired rows can stay listed after shutdown, but every request to them fails.
  const shutdownDate = readLiveModelCatalogStringField(record, ["shutdown_date", "shutdownDate"]);
  if (shutdownDate && Date.parse(shutdownDate) <= Date.now()) {
    return undefined;
  }
  const capabilities = asOptionalRecord(record.capabilities);
  const architecture = asOptionalRecord(record.architecture);
  const topProvider = asOptionalRecord(record.top_provider);
  const modelInfo = asOptionalRecord(record.model_info);
  const nestedRecords = [capabilities, architecture, topProvider, modelInfo];
  const parameterCount = readLiveModelCatalogPositiveSafeIntegerField(record, "parameterCount");
  const advertisedChatCapability = readLiveModelChatCapability(record);
  const exact = fallback.models.find((model) => model.id === id);
  // The listing is evidence for its physical endpoint, not a model-level route override.
  if (metadataPolicy === "configured" && exact && !modelTransportRoutesMatch(fallback, exact)) {
    return exact;
  }
  // Declared evidence decides: the row's own fields, then the catalog. Without it, weak
  // evidence makes an unknown row unlikely chat; no evidence at all is unknown, which
  // downstream treats as chat.
  const chat = advertisedChatCapability ?? exact?.inference?.chat ?? true;
  const unlikely =
    advertisedChatCapability === undefined &&
    !exact &&
    (otherKindInChatListing ||
      NON_TEXT_MODEL_ID_PATTERN.test(id) ||
      unknownModelChatEvidence === "unlikely");

  let configured: ModelDefinitionConfig | undefined;
  if (exact && metadataPolicy !== "account") {
    const contextWindow =
      exact.contextWindow ?? readLiveModelContextWindow([record, ...nestedRecords]);
    const resolvedParameterCount = exact.parameterCount ?? parameterCount;
    const classified =
      chat !== (exact.inference?.chat ?? true) ||
      contextWindow !== exact.contextWindow ||
      resolvedParameterCount !== exact.parameterCount
        ? {
            ...exact,
            inference: { ...exact.inference, chat },
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(resolvedParameterCount !== undefined
              ? { parameterCount: resolvedParameterCount }
              : {}),
          }
        : exact;
    if (metadataPolicy !== "configured") {
      return classified;
    }
    // Config can carry a sparse override (for example, just input), not a complete catalog row.
    configured = classified;
  }
  // Only unknown ids need the provider's request-shaping gate.
  if (
    !exact &&
    advertisedChatCapability !== false &&
    acceptUnknownModel &&
    !acceptUnknownModel({ id, record })
  ) {
    return undefined;
  }
  // Account metadata and authored overrides apply only to the exact model ID.
  const template =
    exact ?? (metadataPolicy ? undefined : findLiveModelTemplate(id, fallback.models));
  const inputModalities = readLiveModelStringArray(
    [record, architecture, capabilities, modelInfo],
    ["input_modalities", "inputModalities", "input"],
  );
  const contextWindow =
    configured?.contextWindow ??
    readLiveModelContextWindow([record, ...nestedRecords]) ??
    template?.contextWindow ??
    128_000;
  const maxTokens =
    readLiveModelPositiveIntegerFromRecords(
      [record, topProvider, capabilities, modelInfo],
      [
        "max_completion_tokens",
        "maxCompletionTokens",
        "max_output_tokens",
        "maxOutputTokens",
        "output_token_limit",
        "outputTokenLimit",
        // Anthropic reports the output cap as max_tokens. Kept last so the
        // unambiguous completion-specific names above still win where both
        // appear, and no provider's existing resolution changes.
        "max_tokens",
        "maxTokens",
      ],
    ) ??
    fallback.maxTokens ??
    template?.maxTokens ??
    resolveDefaultModelMaxTokens(contextWindow);
  const explicitReasoning = readLiveModelCatalogBooleanField(record, [
    "reasoning",
    "supports_reasoning",
    "supportsReasoning",
    "thinking",
  ]);
  const featureNames = readLiveModelStringArray(
    [record, capabilities, modelInfo],
    ["features", "supported_parameters", "supportedParameters"],
  );
  const listedImage =
    metadataPolicy === "account"
      ? readLiveModelCatalogBooleanField(capabilities?.image_input, "supported")
      : undefined;
  const listedThinking =
    metadataPolicy === "account"
      ? readLiveModelCatalogBooleanField(capabilities?.thinking, "supported")
      : undefined;
  // When the listing disagrees with itself, don't advertise a disabled feature.
  const reasoning =
    listedThinking !== false &&
    (explicitReasoning ??
      listedThinking ??
      (featureNames.some((feature) => /reason|think/.test(feature)) ||
        template?.reasoning === true ||
        (metadataPolicy !== "account" && inferLiveModelReasoning(id))));
  const hasListedImage = inputModalities.length ? inputModalities.includes("image") : listedImage;
  const input: ModelDefinitionConfig["input"] =
    hasListedImage === true && listedImage !== false
      ? ["text", "image"]
      : metadataPolicy === "account" && (hasListedImage === false || listedImage === false)
        ? ["text"]
        : (template?.input ?? ["text"]);

  const discovered = {
    reasoning: configured?.reasoning ?? reasoning,
    input: configured?.input ?? input,
    cost: exact?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens:
      configured?.maxTokens ??
      (configured ? asPositiveSafeInteger(fallback.maxTokens) : undefined) ??
      (metadataPolicy === "account" ? Math.min(maxTokens, contextWindow) : maxTokens),
  };
  if (configured) {
    return { ...configured, ...discovered };
  }

  return {
    ...exact,
    id,
    name:
      readLiveModelCatalogStringField(record, ["display_name", "displayName", "name"]) ??
      exact?.name ??
      id,
    ...(!chat || (exact?.inference && advertisedChatCapability !== undefined)
      ? { inference: { ...exact?.inference, chat } }
      : unlikely
        ? { inference: UNLIKELY_CHAT_INFERENCE }
        : {}),
    ...(parameterCount !== undefined ? { parameterCount } : {}),
    ...(template?.api ? { api: template.api } : {}),
    ...discovered,
    ...(template?.compat ? { compat: template.compat } : {}),
    ...(template?.thinkingLevelMap ? { thinkingLevelMap: template.thinkingLevelMap } : {}),
  };
}

export function buildOpenAICompatibleLiveModels(
  rows: readonly unknown[],
  fallback: ModelProviderConfig,
  acceptUnknownModel?: (params: { id: string; record: Record<string, unknown> }) => boolean,
  /** Provider prior for uncatalogued rows without capability evidence. */
  unknownModelChatEvidence?: "unlikely",
  /** Account metadata wins over exact fallbacks; configured overrides never template other IDs. */
  metadataPolicy?: "account" | "configured",
): ModelDefinitionConfig[] {
  // The listing is closed-world for kinds: once a row names a chat kind in a field, rows that
  // carry that field with another, unfamiliar value are unlikely chat (Together `language`).
  // Rows without the field stay unknown.
  const listing = rows.map((row) => ({
    row,
    kinds: [...readLiveModelKinds(asOptionalRecord(row))].map(([field, values]) => ({
      field,
      chat: values.some((value) => CHAT_MODEL_KIND.test(value)),
    })),
  }));
  const chatKindFields = new Set(
    listing.flatMap(({ kinds }) => kinds.filter((kind) => kind.chat).map((kind) => kind.field)),
  );
  const models = listing
    .map(({ row, kinds }) =>
      buildOpenAICompatibleLiveModel(
        row,
        fallback,
        acceptUnknownModel,
        kinds.some((kind) => !kind.chat && chatKindFields.has(kind.field)),
        unknownModelChatEvidence,
        metadataPolicy,
      ),
    )
    .filter((model): model is ModelDefinitionConfig => Boolean(model));
  return [...new Map(models.map((model) => [model.id, model])).values()].toSorted((a, b) =>
    a.id.localeCompare(b.id),
  );
}

const UPSTREAM_PROVIDER_API_BY_PACKAGE = new Map<
  string,
  ProjectedUpstreamProviderCatalogModel["api"]
>([
  ["@ai-sdk/anthropic", "anthropic-messages"],
  ["@ai-sdk/google", "google-generative-ai"],
  ["@ai-sdk/openai", "openai-responses"],
  ["@ai-sdk/openai-compatible", "openai-completions"],
]);

/** Projects authoritative provider-owned model metadata into its runtime transport and capabilities. */
export function projectUpstreamProviderCatalogModel(params: {
  providerId: string;
  provider: UpstreamProviderCatalog;
  model: UpstreamProviderCatalogModel | undefined;
  anthropicBaseUrl?: string;
  defaultBaseUrl?: string;
}): ProjectedUpstreamProviderCatalogModel | undefined {
  const model = asOptionalRecord(params.model);
  const limit = asOptionalRecord(model?.limit);
  const id = readLiveModelCatalogStringField(model, "id");
  const contextWindow = readLiveModelCatalogPositiveSafeIntegerField(limit, "context");
  const maxTokens = readLiveModelCatalogPositiveSafeIntegerField(limit, "output");
  if (!model || !id || !contextWindow || !maxTokens) {
    return undefined;
  }
  const advertisedChatCapability = readLiveModelChatCapability(model);
  const chat = advertisedChatCapability ?? true;
  const unlikely = advertisedChatCapability === undefined && NON_TEXT_MODEL_ID_PATTERN.test(id);

  const modelProvider = asOptionalRecord(model.provider);
  const npm =
    readLiveModelCatalogStringField(modelProvider, "npm") ??
    params.provider.npm ??
    "@ai-sdk/openai-compatible";
  const api = UPSTREAM_PROVIDER_API_BY_PACKAGE.get(npm);
  if (!api) {
    return undefined;
  }
  const canonicalBaseUrl = params.defaultBaseUrl ?? params.provider.api;
  const canonicalOrigin = canonicalBaseUrl ? URL.parse(canonicalBaseUrl)?.origin : undefined;
  const providerBaseUrl = params.provider.api ?? params.defaultBaseUrl;
  const modelBaseUrl = readLiveModelCatalogStringField(modelProvider, "api");
  if (
    !canonicalOrigin ||
    (providerBaseUrl && URL.parse(providerBaseUrl)?.origin !== canonicalOrigin) ||
    (modelBaseUrl && URL.parse(modelBaseUrl)?.origin !== canonicalOrigin)
  ) {
    // Metadata chooses transport, but must never redirect authenticated inference
    // away from the provider endpoint trusted by its owner plugin.
    return undefined;
  }
  const upstreamBaseUrl = modelBaseUrl ?? providerBaseUrl;
  const baseUrl =
    api === "anthropic-messages"
      ? (params.anthropicBaseUrl ?? upstreamBaseUrl?.replace(/\/v1\/?$/, ""))
      : upstreamBaseUrl;
  if (!baseUrl || URL.parse(baseUrl)?.origin !== canonicalOrigin) {
    return undefined;
  }

  const modalities = asOptionalRecord(model.modalities);
  const input: ProjectedUpstreamProviderCatalogModel["input"] = ["text"];
  if (Array.isArray(modalities?.input) && modalities.input.includes("image")) {
    input.push("image");
  }
  const reasoningOptions = Array.isArray(model.reasoning_options)
    ? model.reasoning_options
    : undefined;
  const effortOptions = reasoningOptions?.flatMap((option) => {
    const record = asOptionalRecord(option);
    return record?.type === "effort" && Array.isArray(record.values) ? [record.values] : [];
  });
  // Upstream distinguishes absent controls from no controls and uses null for native "none".
  const reasoningEfforts =
    effortOptions?.length || reasoningOptions?.length === 0
      ? [
          ...new Set(
            effortOptions
              ?.flat()
              .flatMap((value) =>
                value === null ? ["none"] : typeof value === "string" && value ? [value] : [],
              ),
          ),
        ]
      : undefined;
  const contextTokens = readLiveModelCatalogPositiveSafeIntegerField(limit, "input");
  const parameterCount = readLiveModelCatalogPositiveSafeIntegerField(model, "parameterCount");
  return {
    id,
    name: readLiveModelCatalogStringField(model, "name") ?? id,
    ...(!chat
      ? { inference: { chat: false } }
      : unlikely
        ? { inference: UNLIKELY_CHAT_INFERENCE }
        : {}),
    ...(parameterCount !== undefined ? { parameterCount } : {}),
    provider: params.providerId,
    api,
    baseUrl,
    reasoning: readLiveModelCatalogBooleanField(model, "reasoning") ?? false,
    input,
    cost: normalizeUpstreamModelPricing(model.cost) ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    contextWindow,
    ...(contextTokens && contextTokens <= contextWindow ? { contextTokens } : {}),
    maxTokens,
    ...(api === "openai-responses" &&
    reasoningEfforts &&
    reasoningEfforts.length > 0 &&
    !reasoningEfforts.includes("none")
      ? { thinkingLevelMap: { off: null } }
      : {}),
    compat: {
      supportsUsageInStreaming: true,
      maxTokensField: "max_tokens",
      ...(typeof model.tool_call === "boolean" ? { supportsTools: model.tool_call } : {}),
      ...(reasoningEfforts
        ? {
            supportsReasoningEffort: reasoningEfforts.length > 0,
            supportedReasoningEfforts: reasoningEfforts,
          }
        : {}),
      ...(api === "openai-completions"
        ? { supportsDeveloperRole: false, supportsStrictMode: false }
        : {}),
    },
  };
}
