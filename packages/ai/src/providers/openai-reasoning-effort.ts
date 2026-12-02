import { resolveOpenAIThinkingApi } from "@openclaw/model-catalog-core/model-catalog-types";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
/**
 * OpenAI-compatible reasoning-effort normalization. Different GPT families
 * expose different accepted effort enums, so callers map requested values here
 * before constructing provider payloads.
 */
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { resolveOpenAIReasoningEffortMap } from "../transports/openai-reasoning-compat.js";

const ENABLED_REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type OpenAIReasoningEffort = "none" | (typeof ENABLED_REASONING_EFFORTS)[number];

export type OpenAIApiReasoningEffort = OpenAIReasoningEffort | (string & {});

type OpenAIReasoningModel = {
  provider?: unknown;
  id?: unknown;
  name?: unknown;
  api?: unknown;
  baseUrl?: unknown;
  compat?: unknown;
  thinkingLevelMap?: unknown;
};

const GPT_5_REASONING_EFFORTS = ["minimal", "low", "medium", "high"] as const;
const GPT_51_REASONING_EFFORTS = ["none", "low", "medium", "high"] as const;
const GPT_52_REASONING_EFFORTS = ["none", "low", "medium", "high", "xhigh"] as const;
const GPT_56_REASONING_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
const GPT_6_MANDATORY_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const GPT_CODEX_REASONING_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
const GPT_PRO_REASONING_EFFORTS = ["medium", "high", "xhigh"] as const;
const GPT_5_PRO_REASONING_EFFORTS = ["high"] as const;
const GPT_51_CODEX_MAX_REASONING_EFFORTS = ["none", "medium", "high", "xhigh"] as const;
const GPT_51_CODEX_MINI_REASONING_EFFORTS = ["medium"] as const;
const GENERIC_REASONING_EFFORTS = ["low", "medium", "high"] as const;
const CANONICAL_REASONING_EFFORTS = new Set(["none", ...ENABLED_REASONING_EFFORTS, "off"]);

function normalizeModelId(id: string | null | undefined): string {
  return (
    normalizeLowercaseStringOrEmpty(id ?? "")
      // Routers keep the upstream provider qualifier on the wire.
      .replace(/^openai\//u, "")
      .replace(/-\d{4}-\d{2}-\d{2}$/u, "")
  );
}

/** Return whether a model is the GPT-5.4 mini family. */
export function isOpenAIGpt54MiniModel(model: OpenAIReasoningModel): boolean {
  const id = normalizeModelId(typeof model.id === "string" ? model.id : undefined);
  return /^gpt-5\.4-mini(?:-|$)/u.test(id);
}

/** Return whether a model is the GPT-5.5 family. */
export function isOpenAIGpt55Model(model: OpenAIReasoningModel): boolean {
  const id = normalizeModelId(typeof model.id === "string" ? model.id : undefined);
  const name = normalizeModelId(typeof model.name === "string" ? model.name : undefined);
  return /^gpt-5\.5(?:-|$)/u.test(id) || /^gpt-5\.5(?:\s|\(|-|$)/u.test(name);
}

/** Return whether a model is the GPT-5.6 family. */
export function isOpenAIGpt56Model(model: OpenAIReasoningModel): boolean {
  const id = normalizeModelId(typeof model.id === "string" ? model.id : undefined);
  const name = normalizeModelId(typeof model.name === "string" ? model.name : undefined);
  return /^gpt-5\.6(?:-|$)/u.test(id) || /^gpt-5\.6(?:\s|\(|-|$)/u.test(name);
}

/** Apply the native Chat Completions tool contract after callers qualify the endpoint and model ID. */
export function applyOpenAICompletionsToolReasoning(
  payload: Record<string, unknown>,
  model: { id: string; name?: string },
): void {
  if (!Array.isArray(payload.tools) || payload.tools.length === 0) {
    return;
  }
  // Native Chat Completions rejects tools with enabled GPT-5.6 reasoning,
  // and rejects the effort field entirely for GPT-5.4 Mini and GPT-5.5 tools.
  if (isOpenAIGpt56Model(model)) {
    payload.reasoning_effort = "none";
  } else if (isOpenAIGpt54MiniModel(model) || isOpenAIGpt55Model(model)) {
    delete payload.reasoning_effort;
  }
}

/** Return whether a model has a known GPT-6 reasoning and sampling contract. */
export function isOpenAIGpt6Model(model: OpenAIReasoningModel): boolean {
  const id = normalizeModelId(typeof model.id === "string" ? model.id : undefined);
  // GPT-6.2 migration contract (2026-11-17): mandatory reasoning and no sampling.
  // https://developers.openai.com/api/docs/guides/latest-model
  return (
    id === "gpt-6-astra" ||
    id === "gpt-6-sol" ||
    id === "gpt-6-luna" ||
    id === "gpt-6.1-sol" ||
    id === "gpt-6.1-terra" ||
    id === "gpt-6.2-astra" ||
    id === "gpt-6.2-sol"
  );
}

/** Normalize user-facing reasoning effort names to API effort names. */
export function normalizeOpenAIReasoningEffort(effort: string): string {
  const trimmed = effort.trim();
  const folded = trimmed.toLowerCase();
  // Only fold canonical names; provider-native values can be case-sensitive.
  return CANONICAL_REASONING_EFFORTS.has(folded) ? folded : trimmed;
}

function isDisabledReasoningEffort(effort: string): boolean {
  return effort === "none" || effort === "off";
}

/** Resolve the reasoning efforts accepted by a specific OpenAI-compatible model. */
export function resolveOpenAISupportedReasoningEfforts(
  model: OpenAIReasoningModel,
): readonly OpenAIApiReasoningEffort[] {
  return resolveOpenAIModelReasoningEfforts(model) ?? GENERIC_REASONING_EFFORTS;
}

/** Read a declared or known model contract, leaving unknown compatible models unspecified. */
export function resolveOpenAIModelReasoningEfforts(
  model: OpenAIReasoningModel,
): readonly OpenAIApiReasoningEffort[] | undefined {
  const compat = model.compat;
  if (compat && typeof compat === "object") {
    if ((compat as { supportsReasoningEffort?: unknown }).supportsReasoningEffort === false) {
      return [];
    }
    const raw = (compat as { supportedReasoningEfforts?: unknown }).supportedReasoningEfforts;
    if (Array.isArray(raw)) {
      return normalizeUniqueTrimmedStringList(raw);
    }
  }

  const id = normalizeModelId(typeof model.id === "string" ? model.id : undefined);
  const api = resolveOpenAIThinkingApi(model.api);
  const supportsMax = api !== "openai-completions";
  // Azure deployment capabilities remain explicit until its GPT-6 contracts are verified.
  if (isOpenAIGpt6Model(model) && api !== "azure-openai-responses") {
    if (id === "gpt-6.2-astra" || id === "gpt-6.2-sol") {
      return GPT_6_MANDATORY_REASONING_EFFORTS;
    }
    if (id === "gpt-6-astra" || id === "gpt-6.1-sol") {
      return supportsMax ? GPT_6_MANDATORY_REASONING_EFFORTS : GPT_CODEX_REASONING_EFFORTS;
    }
    return supportsMax ? GPT_56_REASONING_EFFORTS : GPT_52_REASONING_EFFORTS;
  }
  if (/^gpt-5\.6(?:-|$)/u.test(id)) {
    return supportsMax ? GPT_56_REASONING_EFFORTS : GPT_52_REASONING_EFFORTS;
  }
  if (id === "gpt-5.1-codex-mini") {
    return GPT_51_CODEX_MINI_REASONING_EFFORTS;
  }
  if (id === "gpt-5.1-codex-max") {
    return GPT_51_CODEX_MAX_REASONING_EFFORTS;
  }
  if (/^gpt-5(?:\.\d+)?-codex(?:-|$)/u.test(id)) {
    return GPT_CODEX_REASONING_EFFORTS;
  }
  if (id === "gpt-5-pro") {
    return GPT_5_PRO_REASONING_EFFORTS;
  }
  if (/^gpt-5\.[2-9](?:\.\d+)?-pro(?:-|$)/u.test(id)) {
    return GPT_PRO_REASONING_EFFORTS;
  }
  if (/^gpt-5\.[2-9](?:\.\d+)?(?:-|$)/u.test(id)) {
    return GPT_52_REASONING_EFFORTS;
  }
  if (/^gpt-5\.1(?:-|$)/u.test(id)) {
    return GPT_51_REASONING_EFFORTS;
  }
  if (/^gpt-5(?:-|$)/u.test(id)) {
    return GPT_5_REASONING_EFFORTS;
  }
  return undefined;
}

/** Check model support, or a specific temperature against the effort sent on the wire. */
export function supportsOpenAITemperature(
  model: OpenAIReasoningModel,
  temperature?: number,
  effort?: string,
): boolean {
  const compat = model.compat;
  if (compat && typeof compat === "object") {
    const declared = (compat as { supportsTemperature?: unknown }).supportsTemperature;
    if (typeof declared === "boolean") {
      return declared;
    }
  }
  const id = normalizeModelId(typeof model.id === "string" ? model.id : undefined);
  if (id === "gpt-5.5" && temperature !== undefined && temperature !== 1) {
    const api = resolveOpenAIThinkingApi(model.api);
    if (api === "openai-completions" || api === "openai-responses") {
      // Omitting effort lets the endpoint choose its default reasoning.
      return effort === "none";
    }
  }
  return (
    (!isOpenAIGpt6Model(model) ||
      resolveOpenAIThinkingApi(model.api) === "azure-openai-responses") &&
    !/^gpt-5\.6(?:-|$)/u.test(id)
  );
}

/** Return whether a model accepts a requested reasoning effort. */
export function supportsOpenAIReasoningEffort(
  model: OpenAIReasoningModel,
  effort: string,
): boolean {
  const requested = normalizeOpenAIReasoningEffort(effort);
  const supported = resolveOpenAIModelReasoningEfforts(model);
  if (supported !== undefined) {
    return supported.includes(requested);
  }
  // A partial mapping declares its wire values without claiming a complete ladder.
  return (
    GENERIC_REASONING_EFFORTS.some((value) => value === requested) ||
    [
      ...Object.values(resolveOpenAIReasoningEffortMap({ compat: model.compat })),
      ...Object.values(asRecord(model.thinkingLevelMap)),
    ].some((value) => typeof value === "string" && value.trim() === requested)
  );
}

/** Read provider mappings without folding provider-native labels. */
export function resolveOpenAIReasoningEffortMapping(
  effort: string,
  mapping: Record<string, string> | undefined,
): string | undefined {
  const requested = normalizeOpenAIReasoningEffort(effort);
  // Config preserves map-key casing; only canonical names get a folded lookup.
  return (
    mapping?.[requested] ??
    (mapping && CANONICAL_REASONING_EFFORTS.has(requested)
      ? Object.entries(mapping).find(
          ([key]) => normalizeOpenAIReasoningEffort(key) === requested,
        )?.[1]
      : undefined)
  );
}

/** Resolve a requested reasoning effort to the closest value supported by the model. */
export function resolveOpenAIReasoningEffortForModel(params: {
  model: OpenAIReasoningModel;
  effort: string;
  fallbackMap?: Record<string, string>;
}): OpenAIApiReasoningEffort | undefined {
  const requested = normalizeOpenAIReasoningEffort(params.effort);
  const mapped = resolveOpenAIReasoningEffortMapping(requested, params.fallbackMap);
  // Fallback maps emit provider-native payload labels; keep their case for exact compat lists.
  const normalized = mapped === undefined ? requested : mapped.trim();
  const supported = resolveOpenAISupportedReasoningEfforts(params.model);
  if (supported.includes(normalized as OpenAIApiReasoningEffort)) {
    return normalized as OpenAIApiReasoningEffort;
  }
  if (requested === "off" && supported.includes("none")) {
    return "none";
  }
  if (isDisabledReasoningEffort(requested) || isDisabledReasoningEffort(normalized)) {
    return undefined;
  }
  const requestedRank = ENABLED_REASONING_EFFORTS.findIndex((effort) => effort === normalized);
  const ranked = ENABLED_REASONING_EFFORTS.filter((effort) => supported.includes(effort));
  return (
    (requestedRank < 0
      ? undefined
      : (ranked.findLast((effort) => ENABLED_REASONING_EFFORTS.indexOf(effort) <= requestedRank) ??
        ranked[0])) ??
    supported.find((effort) => !isDisabledReasoningEffort(normalizeOpenAIReasoningEffort(effort)))
  );
}
