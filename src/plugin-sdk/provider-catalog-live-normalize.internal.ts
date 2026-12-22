import { normalizeUpstreamModelPricing } from "@openclaw/model-catalog-core/model-catalog-pricing";
import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { commonPrefixLength } from "@openclaw/normalization-core/string-normalization";
import {
  resolveOpenAICompatibleModelDefaults,
  resolveVendorModelFacts,
} from "../agents/bundled-model-identity-facts.js";
import { resolveDefaultModelMaxTokens } from "../agents/defaults.js";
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
// unlikely chat, never declared non-chat (#198288 hid such rows; #199998 kept the ID rule).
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

const CHAT_MODEL_ENDPOINT =
  /(?:^|[./:])(?:chat|responses?)(?:$|[./:])|(?:^|[./:_-])(?:chat[-_]completions?|completions?[-_]chat|text[-_]generation)(?:$|[./:_-])/i;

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
  if (asOptionalRecord(record.inference)?.chat === false) {
    return false;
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
  // A generic generate or legacy completions endpoint says nothing about
  // chat. Ollama's completion capability is affirmative, even on mixed models.
  const chatEndpoint = [record, ...nestedRecords].some((source) =>
    ["capabilities", "features", "endpoints", "supported_endpoints"].some((key) => {
      const values = source?.[key];
      return (
        Array.isArray(values) &&
        values.some(
          (value) =>
            typeof value === "string" &&
            ((key === "capabilities" && value.trim().toLowerCase() === "completion") ||
              CHAT_MODEL_ENDPOINT.test(value.trim())),
        )
      );
    }),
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
  return chatKind || chatEndpoint || outputModalities.includes("text") ? true : undefined;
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

export function readEligibleOpenAICompatibleLiveModelId(
  record: Record<string, unknown>,
): string | undefined {
  const id = readOpenAICompatibleLiveModelId(record);
  if (!id || !isSafeLiveModelId(id)) {
    return undefined;
  }
  // These flags are independent. A disabled duplicate must not contribute
  // conflicting size or context metadata to an eligible model with the same ID.
  if (record.active === false || record.enabled === false || record.available === false) {
    return undefined;
  }
  if (record.archived === true || record.deprecated === true) {
    return undefined;
  }
  const shutdownDate = readLiveModelCatalogStringField(record, ["shutdown_date", "shutdownDate"]);
  if (shutdownDate && Date.parse(shutdownDate) <= Date.now()) {
    return undefined;
  }
  return id;
}

// Custom onboarding needs ordered IDs, not inferred limits or deployment metadata.
export function selectLiveChatModelIds(rows: readonly { model: Record<string, unknown> }[]) {
  const selected = new Map<string, boolean | undefined>();
  for (const { model } of rows) {
    const id = readEligibleOpenAICompatibleLiveModelId(model);
    if (!id) {
      continue;
    }
    const chat = readLiveModelChatCapability(model);
    // A bare duplicate cannot override a negative, but an explicit chat route can.
    if (selected.get(id) === undefined || chat === true) {
      selected.set(id, chat);
    }
  }
  return [...selected].flatMap(([id, chat]) => (chat === false ? [] : [id]));
}

export function readLiveModelMaxTokens(record: Record<string, unknown>) {
  return readLiveModelPositiveIntegerFromRecords(
    [
      record,
      asOptionalRecord(record.top_provider),
      asOptionalRecord(record.capabilities),
      asOptionalRecord(record.model_info),
    ],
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
  );
}

export function resolveListedModelDefaults(id: string, record: Record<string, unknown>) {
  const defaults = resolveOpenAICompatibleModelDefaults(id);
  if (!defaults) {
    return undefined;
  }
  const capabilities = asOptionalRecord(record.capabilities);
  const modalities = readLiveModelStringArray(
    [
      record,
      asOptionalRecord(record.architecture),
      capabilities,
      asOptionalRecord(record.model_info),
    ],
    ["input_modalities", "inputModalities", "input"],
  );
  const input: ModelDefinitionConfig["input"] =
    readLiveModelCatalogBooleanField(capabilities?.image_input, "supported") === false ||
    (modalities.length && !modalities.includes("image"))
      ? ["text"]
      : defaults.input;
  const disabled =
    (Array.isArray(record.supported_parameters) &&
      !record.supported_parameters.some(
        (value) =>
          value === "reasoning" || value === "include_reasoning" || value === "reasoning_effort",
      )) ||
    readLiveModelCatalogBooleanField(capabilities?.thinking, "supported") === false ||
    readLiveModelCatalogBooleanField(record, [
      "reasoning",
      "supports_reasoning",
      "supportsReasoning",
      "thinking",
    ]) === false;
  return disabled ? { input, reasoning: false } : { ...defaults, input };
}

function buildOpenAICompatibleLiveModel(
  row: unknown,
  fallback: ModelProviderConfig,
  acceptUnknownModel:
    | ((params: { id: string; record: Record<string, unknown> }) => boolean)
    | undefined,
  otherKindInChatListing: boolean,
  unknownModelChatEvidence: "unlikely" | undefined,
): ModelDefinitionConfig | undefined {
  const record = asOptionalRecord(row);
  const id = record && readEligibleOpenAICompatibleLiveModelId(record);
  if (!record || !id) {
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

  if (exact) {
    const contextWindow =
      exact.contextWindow ?? readLiveModelContextWindow([record, ...nestedRecords]);
    const resolvedParameterCount = exact.parameterCount ?? parameterCount;
    return chat !== (exact.inference?.chat ?? true) ||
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
  }
  // Only unknown ids need the provider's request-shaping gate.
  if (
    advertisedChatCapability !== false &&
    acceptUnknownModel &&
    !acceptUnknownModel({ id, record })
  ) {
    return undefined;
  }
  const defaults =
    chat && fallback.api === "openai-completions"
      ? resolveListedModelDefaults(id, record)
      : undefined;
  const template = defaults ? undefined : findLiveModelTemplate(id, fallback.models);
  const inputModalities = readLiveModelStringArray(
    [record, architecture, capabilities, modelInfo],
    ["input_modalities", "inputModalities", "input"],
  );
  const contextWindow =
    readLiveModelContextWindow([record, ...nestedRecords]) ?? template?.contextWindow ?? 128_000;
  const maxTokens =
    readLiveModelMaxTokens(record) ??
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
  const reasoning =
    defaults?.reasoning ??
    explicitReasoning ??
    (featureNames.some((feature) => /reason|think/.test(feature)) ||
      template?.reasoning === true ||
      resolveVendorModelFacts({ id })?.reasoning === true);
  const input: ModelDefinitionConfig["input"] =
    defaults?.input ??
    (inputModalities.includes("image") ? ["text", "image"] : (template?.input ?? ["text"]));

  return {
    id,
    name: readLiveModelCatalogStringField(record, ["display_name", "displayName", "name"]) ?? id,
    ...(!chat
      ? { inference: { chat: false } }
      : unlikely
        ? { inference: UNLIKELY_CHAT_INFERENCE }
        : {}),
    ...(parameterCount !== undefined ? { parameterCount } : {}),
    ...(reasoning && defaults
      ? { compat: defaults.compat, thinkingLevelMap: defaults.thinkingLevelMap }
      : {}),
    ...(template?.api ? { api: template.api } : {}),
    reasoning,
    input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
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
      ),
    )
    .filter((model): model is ModelDefinitionConfig => Boolean(model));
  // Compare eligible peers after normalizing all supported wire ID aliases. Preserve
  // last-row selection for other metadata and never mutate an exact fallback row.
  const selected = new Map<string, ModelDefinitionConfig>();
  for (const model of models) {
    const previous = selected.get(model.id);
    if (previous && previous.parameterCount !== model.parameterCount) {
      const { parameterCount: _count, ...withoutSize } = model;
      selected.set(model.id, withoutSize);
    } else {
      selected.set(model.id, model);
    }
  }
  return [...selected.values()].toSorted((a, b) => a.id.localeCompare(b.id));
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
