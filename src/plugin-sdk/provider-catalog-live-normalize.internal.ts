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
import {
  modelTransportRoutesMatch,
  modelTransportRoutesPhysicallyMatch,
} from "../agents/model-compat-catalog.js";
import { modelOutputLimitSource, recordModelOutputLimit } from "../config/model-provider-rows.js";
import { copyProfileDefaultOrigin } from "../plugins/provider-manifest-defaults.js";
import { asBoolean } from "../utils/boolean.js";
import { readParsedField } from "../utils/string-readers.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "./provider-model-types.js";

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
  input: ModelDefinitionConfig["input"];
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

const NON_TEXT_MODEL_ID_PATTERN =
  /(?:^|[/_:.-])(?:embed(?:ding)?|rerank(?:er)?|whisper|transcri(?:be|ption)|tts|speech|realtime|moderation|guard|(?:audio|image|video)(?!-text-to-text)|dall-e|flux|sdxl|stable-diffusion|imagen|veo|sora|babbage|davinci|gpt-3[.]5-turbo-instruct)(?:$|[/_:.-])/i;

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

export function readLiveModelContextWindow(record: Record<string, unknown>): number | undefined {
  const records = [
    record,
    asOptionalRecord(record.capabilities),
    asOptionalRecord(record.architecture),
    asOptionalRecord(record.top_provider),
    asOptionalRecord(record.model_info),
  ];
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
    "max_input_tokens",
    "maxInputTokens",
  ]);
}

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
      "max_tokens",
      "maxTokens",
    ],
  );
}

export type OpenAICompatibleModelDiscoveryRow = {
  model: Record<string, unknown>;
  props?: Record<string, unknown>;
};

type LiveCatalogCandidate = {
  source: OpenAICompatibleModelDiscoveryRow;
  id: string;
  chat: boolean | undefined;
  servingTokens: number | undefined;
  audioDecision?: boolean;
  peers?: Record<string, unknown>[];
};

export type SelectedLiveCatalogRow = OpenAICompatibleModelDiscoveryRow &
  Omit<LiveCatalogCandidate, "source">;

function catalogLimit({ source, servingTokens }: LiveCatalogCandidate) {
  return servingTokens ?? readLiveModelContextWindow(source.model) ?? Infinity;
}

function preferDeployment(next: LiveCatalogCandidate, previous: LiveCatalogCandidate) {
  const nextLimit = catalogLimit(next);
  const previousLimit = catalogLimit(previous);
  if (nextLimit !== previousLimit) {
    return nextLimit < previousLimit;
  }
  if ((next.servingTokens === undefined) !== (previous.servingTokens === undefined)) {
    return next.servingTokens !== undefined;
  }
  return (
    (readLiveModelMaxTokens(next.source.model) ?? Infinity) <
    (readLiveModelMaxTokens(previous.source.model) ?? Infinity)
  );
}

export function selectLiveCatalogRows(
  rows: readonly OpenAICompatibleModelDiscoveryRow[],
  options?: {
    accept?: (model: Record<string, unknown>) => boolean;
    prefer?: (model: Record<string, unknown>) => boolean;
  },
) {
  const acceptedRows: OpenAICompatibleModelDiscoveryRow[] = [];
  const selected = new Map<string, LiveCatalogCandidate>();
  for (const source of rows) {
    const { model } = source;
    const id = readEligibleOpenAICompatibleLiveModelId(model);
    if (!id || options?.accept?.(model) === false) {
      continue;
    }
    acceptedRows.push(source);
    const next: LiveCatalogCandidate = {
      source,
      id,
      chat: readLiveModelChatCapability(model),
      servingTokens: asPositiveSafeInteger(model.max_model_len),
    };
    const previous = selected.get(id);
    if (!previous) {
      selected.set(id, next);
      continue;
    }
    // An endpoint can publish a chat and an embedding under one ID. A bare
    // duplicate can't turn an explicit negative into a chat model.
    if (previous.chat !== next.chat) {
      if (next.chat === true || previous.chat === undefined) {
        selected.set(id, next);
      }
      continue;
    }
    if (options?.prefer && options.prefer(model) !== options.prefer(previous.source.model)) {
      if (options.prefer(model)) {
        selected.set(id, next);
      }
      continue;
    }
    // For equally eligible rows keep the tighter ceiling, and withhold
    // conflicting parameter counts instead of guessing from listing order.
    const peers = previous.peers ?? [previous.source.model];
    peers.push(model);
    const chosen = preferDeployment(next, previous) ? next : previous;
    chosen.peers = peers;
    selected.set(id, chosen);
  }
  const eligibleCapabilities = collectEligibleLiveModelCapabilities(
    acceptedRows.map(({ model }) => model),
    (row) => {
      const record = asOptionalRecord(row);
      return record ? readEligibleOpenAICompatibleLiveModelId(record) : undefined;
    },
  );
  for (const candidate of selected.values()) {
    const decision = eligibleCapabilities.get(candidate.id)?.audioDecision;
    if (candidate.chat !== false && decision !== undefined) {
      candidate.audioDecision = decision;
    }
  }
  return [...selected.values()];
}

export function projectLiveCatalogRow({
  source,
  ...entry
}: LiveCatalogCandidate): SelectedLiveCatalogRow {
  const selected = { ...source, ...entry };
  // The proxy routes by public ID. A larger context deployment can still
  // impose a smaller output limit than the row selected for input.
  if (entry.peers) {
    const output = entry.peers.reduce(
      (limit, peer) => Math.min(limit, readLiveModelMaxTokens(peer) ?? Infinity),
      Infinity,
    );
    if (output < (readLiveModelMaxTokens(source.model) ?? Infinity)) {
      selected.model = { ...source.model, max_completion_tokens: output };
    }
  }
  const count = asPositiveSafeInteger(source.model.parameterCount);
  if (
    count !== undefined &&
    entry.peers?.some((peer) => asPositiveSafeInteger(peer.parameterCount) !== count)
  ) {
    const { parameterCount: _count, ...model } = selected.model;
    selected.model = model;
  }
  if (entry.chat !== false && entry.audioDecision !== undefined) {
    selected.model = applySelectedLiveModelAudioDecision(selected.model, entry.audioDecision);
  }
  return selected;
}

export function applySelectedLiveModelAudioDecision<T extends Record<string, unknown>>(
  model: T,
  audioDecision: boolean | undefined,
): T {
  if (audioDecision === undefined || readLiveModelChatCapability(model) === false) {
    return model;
  }
  const currentDecision = readLiveModelAudioInputDecision(model);
  if (!audioDecision && currentDecision !== false) {
    return {
      ...model,
      inference: { ...asOptionalRecord(model.inference), audioInput: false },
    };
  }
  if (audioDecision && currentDecision === undefined) {
    return {
      ...model,
      inference: { ...asOptionalRecord(model.inference), audioInput: true },
    };
  }
  return model;
}

export type EligibleLiveModelCapabilities = {
  chat: boolean | undefined;
  audioDecision: boolean | undefined;
};

type LiveModelSelection<T> = EligibleLiveModelCapabilities & { representative: T };

function selectLiveModelCandidate<T>(
  byId: Map<string, LiveModelSelection<T>>,
  id: string,
  row: unknown,
  representative: T,
  tie: "first" | "last",
) {
  const rowChat = readLiveModelChatCapability(row);
  const rowAudio = rowChat === false ? undefined : readLiveModelAudioInputDecision(row);
  const existing = byId.get(id);
  if (!existing) {
    byId.set(id, { chat: rowChat, audioDecision: rowAudio, representative });
    return;
  }
  const chat =
    existing.chat === true || rowChat === true
      ? true
      : existing.chat === false || rowChat === false
        ? false
        : undefined;
  const audioDecision =
    existing.audioDecision === false || rowAudio === false
      ? false
      : existing.audioDecision === true || rowAudio === true
        ? true
        : undefined;
  byId.set(id, {
    chat,
    audioDecision,
    representative:
      existing.chat === chat && (rowChat !== chat || tie === "first")
        ? existing.representative
        : representative,
  });
}

export function collectEligibleLiveModelCapabilities<T>(
  rows: readonly T[],
  readId: (row: unknown) => string | undefined,
) {
  const byId = new Map<string, LiveModelSelection<T>>();
  for (const row of rows) {
    const record = asOptionalRecord(row);
    if (!record || readEligibleOpenAICompatibleLiveModelId(record) === undefined) {
      continue;
    }
    const id = readId(row);
    if (!id) {
      continue;
    }
    selectLiveModelCandidate(byId, id, row, row, "first");
  }
  return byId;
}

function readLiveModelAudioCapability(
  capabilities: Record<string, unknown> | undefined,
): boolean | undefined {
  return (
    readLiveModelCatalogBooleanField(capabilities?.audio_input, "supported") ??
    readLiveModelCatalogBooleanField(capabilities, ["audio_input", "audioInput", "audio"])
  );
}

export function readLiveModelAudioInputDecision(row: unknown): boolean | undefined {
  const record = asOptionalRecord(row);
  if (!record) {
    return undefined;
  }
  const recordInference = asOptionalRecord(record.inference);
  if (recordInference?.audioInput === false) {
    return false;
  }
  const capabilities = asOptionalRecord(record.capabilities);
  const architecture = asOptionalRecord(record.architecture);
  const modelInfo = asOptionalRecord(record.model_info);
  const modalities = readLiveModelStringArray(
    [record, asOptionalRecord(record.modalities), architecture, capabilities, modelInfo],
    ["input_modalities", "inputModalities", "input"],
  );
  const listedAudio = readLiveModelAudioCapability(capabilities);
  if (listedAudio === false) {
    return false;
  }
  if (modalities.length > 0) {
    return modalities.includes("audio");
  }
  return listedAudio ?? (recordInference?.audioInput === true ? true : undefined);
}

export function applyAudioInputModality(
  base: ModelDefinitionConfig["input"],
  allowAudio: boolean,
  stripAudio = false,
): ModelDefinitionConfig["input"] {
  if (allowAudio) {
    return base.includes("audio") ? base : [...base, "audio"];
  }
  if (stripAudio && base.includes("audio")) {
    const filtered = base.filter((modality) => modality !== "audio");
    return filtered.length > 0 ? filtered : ["text"];
  }
  return base;
}

function reconcileModelAudioInference(
  base: ModelDefinitionConfig["inference"],
  chat: boolean,
  options: { deny: boolean; clearDenial: boolean },
): ModelDefinitionConfig["inference"] {
  if (options.deny) {
    return { ...base, chat, audioInput: false };
  }
  if (options.clearDenial && base?.audioInput === false) {
    const { audioInput: _audioInput, ...rest } = base;
    if (chat && rest.chatEvidence === undefined && rest.decision === undefined) {
      return undefined;
    }
    return { ...rest, chat };
  }
  return base;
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
  const baseInput: ModelDefinitionConfig["input"] =
    readLiveModelCatalogBooleanField(capabilities?.image_input, "supported") === false ||
    (modalities.length && !modalities.includes("image"))
      ? ["text"]
      : defaults.input;
  const audioDecision = readLiveModelAudioInputDecision(record);
  const input = applyAudioInputModality(baseInput, audioDecision === true, audioDecision === false);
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
  metadataPolicy: "account" | "configured" | undefined,
): ModelDefinitionConfig | undefined {
  const record = asOptionalRecord(row);
  const id = record && readEligibleOpenAICompatibleLiveModelId(record);
  if (!record || !id) {
    return undefined;
  }
  const capabilities = asOptionalRecord(record.capabilities);
  const architecture = asOptionalRecord(record.architecture);
  const modelInfo = asOptionalRecord(record.model_info);
  const parameterCount = readLiveModelCatalogPositiveSafeIntegerField(record, "parameterCount");
  const advertisedChatCapability = readLiveModelChatCapability(record);
  const exact = fallback.models.find((model) => model.id === id);
  if (metadataPolicy === "configured" && exact && !modelTransportRoutesMatch(fallback, exact)) {
    return exact;
  }
  const chat = advertisedChatCapability ?? exact?.inference?.chat ?? true;
  const unlikely =
    advertisedChatCapability === undefined &&
    !exact &&
    (otherKindInChatListing ||
      NON_TEXT_MODEL_ID_PATTERN.test(id) ||
      unknownModelChatEvidence === "unlikely");

  const inputModalities = readLiveModelStringArray(
    [record, architecture, capabilities, modelInfo],
    ["input_modalities", "inputModalities", "input"],
  );
  const audioDecision = readLiveModelAudioInputDecision(record);
  const exactRouteAllowsAudio = (exact?.api ?? fallback.api) !== "anthropic-messages";
  const allowExactAudio = chat && exactRouteAllowsAudio && audioDecision === true;

  let configured: ModelDefinitionConfig | undefined;
  if (exact && metadataPolicy !== "account") {
    const contextWindow = exact.contextWindow ?? readLiveModelContextWindow(record);
    const resolvedParameterCount = exact.parameterCount ?? parameterCount;
    const exactRouteMatches = modelTransportRoutesPhysicallyMatch(fallback, exact);
    const exactInput = Array.isArray(exact.input)
      ? exactRouteMatches
        ? applyAudioInputModality(exact.input, allowExactAudio, audioDecision === false)
        : exact.input
      : undefined;
    const audioDenied = exactRouteMatches && chat && audioDecision === false;
    const clearExactAudioDenial =
      exactRouteMatches && allowExactAudio && exact.inference?.audioInput === false;
    const chatChanged = chat !== (exact.inference?.chat ?? true);
    const inferenceChanged =
      chatChanged ||
      (audioDenied && exact.inference?.audioInput !== false) ||
      clearExactAudioDenial;
    const nextExactInference = inferenceChanged
      ? reconcileModelAudioInference(
          chatChanged ? { ...exact.inference, chat } : exact.inference,
          chat,
          { deny: audioDenied, clearDenial: clearExactAudioDenial },
        )
      : exact.inference;
    const classified =
      inferenceChanged ||
      contextWindow !== exact.contextWindow ||
      resolvedParameterCount !== exact.parameterCount ||
      exactInput !== exact.input
        ? (() => {
            const { inference: _existingInference, ...exactWithoutInference } = exact;
            return {
              ...exactWithoutInference,
              ...(exactInput !== undefined ? { input: exactInput } : {}),
              ...(nextExactInference ? { inference: nextExactInference } : {}),
              ...(contextWindow !== undefined ? { contextWindow } : {}),
              ...(resolvedParameterCount !== undefined
                ? { parameterCount: resolvedParameterCount }
                : {}),
            };
          })()
        : exact;
    const sourced = recordModelOutputLimit(classified, modelOutputLimitSource(exact));
    if (metadataPolicy !== "configured") {
      return sourced;
    }
    configured = sourced;
  }
  if (
    !exact &&
    advertisedChatCapability !== false &&
    acceptUnknownModel &&
    !acceptUnknownModel({ id, record })
  ) {
    return undefined;
  }
  const defaults =
    chat && !exact && fallback.api === "openai-completions"
      ? resolveListedModelDefaults(id, record)
      : undefined;
  const template =
    exact ?? (metadataPolicy || defaults ? undefined : findLiveModelTemplate(id, fallback.models));
  const effectiveRouteAllowsAudio =
    (exact?.api ?? template?.api ?? fallback.api) !== "anthropic-messages";
  const allowListedAudio = chat && effectiveRouteAllowsAudio && audioDecision === true;
  const contextWindow =
    configured?.contextWindow ??
    readLiveModelContextWindow(record) ??
    template?.contextWindow ??
    128_000;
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
  const listedImage =
    metadataPolicy === "account"
      ? readLiveModelCatalogBooleanField(capabilities?.image_input, "supported")
      : undefined;
  const listedThinking =
    metadataPolicy === "account"
      ? readLiveModelCatalogBooleanField(capabilities?.thinking, "supported")
      : undefined;
  const reasoning =
    listedThinking !== false &&
    (defaults?.reasoning ??
      explicitReasoning ??
      listedThinking ??
      (featureNames.some((feature) => /reason|think/.test(feature)) ||
        template?.reasoning === true ||
        (metadataPolicy !== "account" && resolveVendorModelFacts({ id })?.reasoning === true)));
  const hasListedImage = inputModalities.length ? inputModalities.includes("image") : listedImage;
  const baseInput: ModelDefinitionConfig["input"] =
    defaults?.input ??
    (hasListedImage === true && listedImage !== false
      ? ["text", "image"]
      : metadataPolicy === "account" && (hasListedImage === false || listedImage === false)
        ? ["text"]
        : (template?.input ?? ["text"]));
  const effectiveRoute = {
    api: exact?.api ?? template?.api ?? fallback.api,
    baseUrl: exact?.baseUrl ?? fallback.baseUrl,
  };
  const effectiveRouteMatches = modelTransportRoutesPhysicallyMatch(fallback, effectiveRoute);
  const input = effectiveRouteMatches
    ? applyAudioInputModality(
        baseInput,
        allowListedAudio,
        audioDecision === false || !effectiveRouteAllowsAudio || (!exact && audioDecision !== true),
      )
    : exact
      ? (exact.input ?? baseInput)
      : applyAudioInputModality(baseInput, false, true);
  const baseInference =
    !chat || (exact?.inference && advertisedChatCapability !== undefined)
      ? { ...exact?.inference, chat }
      : unlikely
        ? UNLIKELY_CHAT_INFERENCE
        : exact?.inference;
  const inference = reconcileModelAudioInference(baseInference, chat, {
    deny: effectiveRouteMatches && chat && audioDecision === false,
    clearDenial: effectiveRouteMatches && allowListedAudio,
  });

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
    return recordModelOutputLimit(
      { ...configured, ...discovered },
      configured.maxTokens !== undefined
        ? modelOutputLimitSource(configured)
        : {
            maxTokens:
              asPositiveSafeInteger(fallback.maxTokens) ??
              readLiveModelMaxTokens(record) ??
              fallback.maxTokens,
          },
    );
  }

  const { inference: _exactInference, ...exactWithoutInference } = exact ?? {};
  const result = {
    ...exactWithoutInference,
    ...(reasoning && defaults
      ? { compat: defaults.compat, thinkingLevelMap: defaults.thinkingLevelMap }
      : {}),
    id,
    name:
      readLiveModelCatalogStringField(record, ["display_name", "displayName", "name"]) ??
      exact?.name ??
      id,
    ...(inference ? { inference } : {}),
    ...(parameterCount !== undefined ? { parameterCount } : {}),
    ...(template?.api ? { api: template.api } : {}),
    ...discovered,
    // A prefix match can supply transport defaults, but only the exact model
    // owns the profile that supplied them.
    ...(template?.compat
      ? { compat: copyProfileDefaultOrigin(template.compat, exact?.compat) }
      : {}),
    ...(template?.thinkingLevelMap ? { thinkingLevelMap: template.thinkingLevelMap } : {}),
  };
  const declaredMaxTokens = readLiveModelMaxTokens(record) ?? fallback.maxTokens;
  return recordModelOutputLimit(
    result,
    declaredMaxTokens !== undefined
      ? effectiveRouteMatches
        ? { maxTokens: declaredMaxTokens }
        : {}
      : exact
        ? modelOutputLimitSource(exact)
        : {},
  );
}

export function buildOpenAICompatibleLiveModels(
  rows: readonly unknown[],
  fallback: ModelProviderConfig,
  acceptUnknownModel?: (params: { id: string; record: Record<string, unknown> }) => boolean,
  unknownModelChatEvidence?: "unlikely",
  metadataPolicy?: "account" | "configured",
): ModelDefinitionConfig[] {
  // An account can expose several deployments under one public ID. Refresh must
  // pick the same eligible row as setup before it applies the account limits.
  const selectedRows =
    metadataPolicy === "account"
      ? selectLiveCatalogRows(
          rows.flatMap((row) => {
            const model = asOptionalRecord(row);
            return model ? [{ model }] : [];
          }),
        ).map((entry) => projectLiveCatalogRow(entry).model)
      : rows;
  const listing = selectedRows.map((row) => ({
    row,
    kinds: [...readLiveModelKinds(asOptionalRecord(row))].map(([field, values]) => ({
      field,
      chat: values.some((value) => CHAT_MODEL_KIND.test(value)),
    })),
  }));
  const chatKindFields = new Set(
    listing.flatMap(({ kinds }) => kinds.filter((kind) => kind.chat).map((kind) => kind.field)),
  );
  const byId = new Map<string, LiveModelSelection<ModelDefinitionConfig>>();
  for (const { row, kinds } of listing) {
    const model = buildOpenAICompatibleLiveModel(
      row,
      fallback,
      acceptUnknownModel,
      kinds.some((kind) => !kind.chat && chatKindFields.has(kind.field)),
      unknownModelChatEvidence,
      metadataPolicy,
    );
    if (model) {
      selectLiveModelCandidate(byId, model.id, row, model, "last");
    }
  }
  const reconciled = new Map<string, ModelDefinitionConfig>();
  for (const [id, { representative: model, audioDecision }] of byId) {
    const decision = metadataPolicy === "account" ? undefined : audioDecision;
    if (
      model.inference?.chat === false ||
      decision === undefined ||
      !modelTransportRoutesPhysicallyMatch(fallback, model)
    ) {
      reconciled.set(id, model);
      continue;
    }
    const routeAllowsAudio = (model.api ?? fallback.api) !== "anthropic-messages";
    const currentInput = Array.isArray(model.input) ? model.input : undefined;
    if (!decision && model.inference?.audioInput !== false) {
      reconciled.set(
        id,
        recordModelOutputLimit(
          {
            ...model,
            ...(currentInput !== undefined
              ? { input: applyAudioInputModality(currentInput, false, true) }
              : {}),
            inference: { ...model.inference, chat: true, audioInput: false },
          },
          modelOutputLimitSource(model),
        ),
      );
    } else if (
      decision &&
      routeAllowsAudio &&
      (!currentInput?.includes("audio") || model.inference?.audioInput === false)
    ) {
      const nextInference = reconcileModelAudioInference(model.inference, true, {
        deny: false,
        clearDenial: true,
      });
      const { inference: _existingInference, ...modelWithoutInference } = model;
      reconciled.set(
        id,
        recordModelOutputLimit(
          {
            ...modelWithoutInference,
            input: applyAudioInputModality(currentInput ?? ["text"], true),
            ...(nextInference ? { inference: nextInference } : {}),
          },
          modelOutputLimitSource(model),
        ),
      );
    } else {
      reconciled.set(id, model);
    }
  }
  return [...reconciled.values()].toSorted((a, b) => a.id.localeCompare(b.id));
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
  const audioDecision = readLiveModelAudioInputDecision(model);
  if (chat && api !== "anthropic-messages" && audioDecision === true) {
    input.push("audio");
  }
  const reasoningOptions = Array.isArray(model.reasoning_options)
    ? model.reasoning_options
    : undefined;
  const effortOptions = reasoningOptions?.flatMap((option) => {
    const record = asOptionalRecord(option);
    return record?.type === "effort" && Array.isArray(record.values) ? [record.values] : [];
  });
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
  const audioDenied = audioDecision === false;
  const inference = !chat
    ? { chat: false }
    : unlikely
      ? audioDenied
        ? { ...UNLIKELY_CHAT_INFERENCE, audioInput: false }
        : UNLIKELY_CHAT_INFERENCE
      : audioDenied
        ? { chat: true, audioInput: false }
        : undefined;
  return {
    id,
    name: readLiveModelCatalogStringField(model, "name") ?? id,
    ...(inference ? { inference } : {}),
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
