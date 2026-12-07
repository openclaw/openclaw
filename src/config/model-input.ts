import { parseModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import {
  normalizeGooglePreviewModelId,
  normalizeTogetherModelId,
} from "@openclaw/model-catalog-core/provider-model-id-normalize";
import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord as isPlainRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalString,
  resolvePrimaryStringValue,
} from "@openclaw/normalization-core/string-coerce";
import { ALL_THINKING_LEVELS } from "../auto-reply/thinking.shared.js";
import type { AgentModelEntryConfig, AgentThinkingLevel } from "./types.agent-defaults.js";
import type { AgentModelConfig, AgentToolModelConfig } from "./types.agents-shared.js";

/** One ordered entry of an agent model chain: a ref plus an optional reasoning level. */
export type AgentModelChainEntry = {
  /** Provider/model ref, optionally carrying an `@provider:profile` auth-profile suffix. */
  model: string;
  /** Reasoning level for this entry; omitted inherits the agent/default level. */
  thinking?: AgentThinkingLevel;
};

/** The reasoning levels a chain entry may carry; matches the config schema enum. */
function isAgentThinkingLevel(value: string): value is AgentThinkingLevel {
  return (ALL_THINKING_LEVELS as readonly string[]).includes(value);
}

/** Reads a validated reasoning level from stored config. */
function readAgentThinkingLevel(value: unknown): AgentThinkingLevel | undefined {
  const normalized = normalizeOptionalString(value);
  return normalized && isAgentThinkingLevel(normalized) ? normalized : undefined;
}

type AgentModelListLike = {
  primary?: string;
  fallbacks?: Array<string | AgentModelChainEntry>;
};

type AgentModelInput = AgentModelConfig | AgentToolModelConfig;

/** A fallback entry record: the object form `{ model, thinking? }`. */
function isAgentModelChainEntryRecord(
  value: unknown,
): value is { model: string; thinking?: unknown } {
  return isPlainRecord(value) && typeof value.model === "string";
}

/** Reads one fallback entry as a chain entry, dropping non-string entries. */
function readAgentModelChainEntry(raw: unknown): AgentModelChainEntry | undefined {
  if (typeof raw === "string") {
    return { model: raw };
  }
  if (!isAgentModelChainEntryRecord(raw)) {
    return undefined;
  }
  const thinking = readAgentThinkingLevel(raw.thinking);
  return thinking ? { model: raw.model, thinking } : { model: raw.model };
}

/** Reads the raw fallbacks array from agent or tool model config, if present. */
function readAgentModelFallbacks(model?: AgentModelInput): unknown[] | undefined {
  if (!model || typeof model !== "object") {
    return undefined;
  }
  const fallbacks = (model as { fallbacks?: unknown }).fallbacks;
  return Array.isArray(fallbacks) ? fallbacks : undefined;
}

/** Returns the primary model ref from either string or object-style agent model config. */
export function resolveAgentModelPrimaryValue(model?: AgentModelInput): string | undefined {
  return resolvePrimaryStringValue(model);
}

/** Returns configured fallback model refs, preserving their configured order. */
export function resolveAgentModelFallbackValues(model?: AgentModelInput): string[] {
  const fallbacks = readAgentModelFallbacks(model);
  if (!fallbacks) {
    return [];
  }
  return fallbacks
    .map((entry) => readAgentModelChainEntry(entry)?.model)
    .filter((entry): entry is string => typeof entry === "string");
}

/** Returns the ordered fallback entries, preserving each entry's reasoning level. */
export function resolveAgentModelFallbackEntries(model?: AgentModelInput): AgentModelChainEntry[] {
  const fallbacks = readAgentModelFallbacks(model);
  if (!fallbacks) {
    return [];
  }
  const entries: AgentModelChainEntry[] = [];
  for (const raw of fallbacks) {
    const entry = readAgentModelChainEntry(raw);
    if (entry) {
      entries.push(entry);
    }
  }
  return entries;
}

/** Reasoning level configured for the primary entry, if any. */
export function resolveAgentModelPrimaryThinkingValue(
  model?: AgentModelInput,
): AgentThinkingLevel | undefined {
  if (!model || typeof model !== "object") {
    return undefined;
  }
  return readAgentThinkingLevel((model as { primaryThinking?: unknown }).primaryThinking);
}

/**
 * The agent's ordered model chain: the primary entry first (when configured), then the
 * fallbacks in order. Each entry keeps its auth-profile suffix and reasoning level.
 */
export function resolveAgentModelChainEntries(model?: AgentModelInput): AgentModelChainEntry[] {
  const primary = resolveAgentModelPrimaryValue(model);
  const primaryThinking = resolveAgentModelPrimaryThinkingValue(model);
  const chain: AgentModelChainEntry[] = primary
    ? [{ model: primary, ...(primaryThinking ? { thinking: primaryThinking } : {}) }]
    : [];
  return [...chain, ...resolveAgentModelFallbackEntries(model)];
}

/** An explicit primary starts its own chain; an omitted primary inherits unless fallbacks are set. */
export function resolveSelectedModelFallbacksOverride(
  raw: AgentModelConfig | undefined,
): string[] | undefined {
  if (!raw) {
    return undefined;
  }
  if (typeof raw === "string") {
    return resolvePrimaryStringValue(raw) ? [] : undefined;
  }
  // An explicitly provided empty array disables inherited fallbacks.
  if (!Object.hasOwn(raw, "fallbacks")) {
    return Object.hasOwn(raw, "primary") && resolvePrimaryStringValue(raw) ? [] : undefined;
  }
  // Fallback entries may be object-form (`{ model, thinking? }`); the override list is refs only.
  return Array.isArray(raw.fallbacks) ? resolveAgentModelFallbackValues(raw) : undefined;
}

/**
 * Lossless sibling of {@link resolveSelectedModelFallbacksOverride}: keeps each entry's
 * reasoning level so a run can apply the level configured for the entry that runs.
 */
export function resolveSelectedModelFallbackEntriesOverride(
  raw: AgentModelConfig | undefined,
): AgentModelChainEntry[] | undefined {
  if (!raw) {
    return undefined;
  }
  if (typeof raw === "string") {
    return resolvePrimaryStringValue(raw) ? [] : undefined;
  }
  if (!Object.hasOwn(raw, "fallbacks")) {
    return Object.hasOwn(raw, "primary") && resolvePrimaryStringValue(raw) ? [] : undefined;
  }
  return Array.isArray(raw.fallbacks) ? resolveAgentModelFallbackEntries(raw) : undefined;
}

/** Returns a positive finite tool timeout rounded down to whole milliseconds. */
export function resolveAgentModelTimeoutMsValue(model?: AgentModelInput): number | undefined {
  if (!model || typeof model !== "object") {
    return undefined;
  }
  const timeout = asPositiveFiniteNumber((model as { timeoutMs?: unknown }).timeoutMs);
  return timeout === undefined ? undefined : Math.floor(timeout);
}

/** Converts legacy string model config into the object shape used by model patch helpers. */
export function toAgentModelListLike(model?: AgentModelConfig): AgentModelListLike | undefined {
  if (typeof model === "string") {
    const primary = normalizeOptionalString(model);
    return primary ? { primary } : undefined;
  }
  if (!model || typeof model !== "object") {
    return undefined;
  }
  return model;
}

const GOOGLE_PROVIDER_IDS = new Set(["google", "google-gemini-cli", "google-vertex"]);

/** Applies existing Google/Together model fixes while preserving literal catalog namespaces. */
export function normalizeProviderCatalogModelIdForConfig(provider: string, model: string): string {
  if (GOOGLE_PROVIDER_IDS.has(provider) || model.startsWith("google/")) {
    return normalizeGooglePreviewModelId(model);
  }
  return provider === "together" ? normalizeTogetherModelId(model) : model;
}

/** Canonicalizes provider/model refs before they are persisted to config. */
export function normalizeAgentModelRefForConfig(model: string): string {
  const trimmed = model.trim();
  const parsed = parseModelCatalogRef(trimmed);
  if (!parsed) {
    return trimmed;
  }

  const { provider, modelId: modelSuffix } = parsed;
  const normalizedModel = normalizeProviderCatalogModelIdForConfig(provider, modelSuffix);
  return `${provider}/${normalizedModel}`;
}

/** Normalizes primary/fallback refs without replacing unchanged config values. */
export function normalizeAgentModelSelectionForConfig(value: unknown): unknown {
  if (typeof value === "string") {
    return normalizeAgentModelRefForConfig(value);
  }
  if (!isPlainRecord(value)) {
    return value;
  }

  let next = value;
  const assign = (key: string, candidate: unknown) => {
    if (candidate !== next[key]) {
      next = { ...next, [key]: candidate };
    }
  };
  if (typeof value.primary === "string") {
    assign("primary", normalizeAgentModelRefForConfig(value.primary));
  }
  if (Array.isArray(value.fallbacks)) {
    const originalFallbacks = value.fallbacks;
    const fallbacks = originalFallbacks.map((fallback) => {
      if (typeof fallback === "string") {
        return normalizeAgentModelRefForConfig(fallback);
      }
      if (isAgentModelChainEntryRecord(fallback)) {
        const model = normalizeAgentModelRefForConfig(fallback.model);
        return model === fallback.model ? fallback : { ...fallback, model };
      }
      return fallback;
    });
    if (fallbacks.some((fallback, index) => fallback !== originalFallbacks[index])) {
      assign("fallbacks", fallbacks);
    }
  }
  return next;
}

export function mergeAgentModelEntryForConfig(
  existing: AgentModelEntryConfig | undefined,
  incoming: AgentModelEntryConfig,
): AgentModelEntryConfig;
export function mergeAgentModelEntryForConfig(existing: unknown, incoming: unknown): unknown;
export function mergeAgentModelEntryForConfig(existing: unknown, incoming: unknown): unknown {
  if (!isPlainRecord(existing) || !isPlainRecord(incoming)) {
    return incoming;
  }

  const existingParams = isPlainRecord(existing.params) ? existing.params : undefined;
  const incomingParams = isPlainRecord(incoming.params) ? incoming.params : undefined;
  return {
    ...existing,
    ...incoming,
    ...(existingParams || incomingParams
      ? { params: { ...existingParams, ...incomingParams } }
      : undefined),
  };
}

/** Normalizes model map keys and merges entries that collapse to the same canonical ref. */
export function normalizeAgentModelMapForConfig<T extends Record<string, unknown>>(models: T): T {
  let mutated = false;
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(models)) {
    const normalizedKey = normalizeAgentModelRefForConfig(key);
    if (normalizedKey !== key || Object.hasOwn(next, normalizedKey)) {
      mutated = true;
    }
    // Later entries win, but nested params merge so provider defaults are not discarded.
    next[normalizedKey] = mergeAgentModelEntryForConfig(next[normalizedKey], entry);
  }
  return (mutated ? next : models) as T;
}
