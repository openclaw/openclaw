import { supportsNativeOpenAIResponsesEndpoint } from "@openclaw/ai/internal/openai-responses-payload-policy";
import { listMappedModelThinkingLevels } from "@openclaw/model-catalog-core/model-catalog-types";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import type { PreparedCandidateModelProfile } from "../agents/model-profile.types.js";
import type { Model } from "../llm/types.js";
import { resolveClaudeThinkingProfile } from "../plugins/provider-claude-thinking.js";
import { hasProfileDefaultOrigin } from "../plugins/provider-manifest-defaults.js";
import { resolveEffectiveThinkingProfile } from "../plugins/provider-thinking.js";
import type {
  ProviderThinkingPolicySource,
  ProviderThinkingProfile,
} from "../plugins/provider-thinking.types.js";
import { indexFirstByKey } from "../shared/dedupe-by-key.js";
import { modelKey as legacyModelKey } from "../shared/model-key.js";
import {
  BASE_THINKING_LEVELS,
  isProviderThinkLevel,
  normalizeThinkLevel,
  THINKING_LEVEL_RANKS,
} from "./thinking.shared.js";
import type { ProviderThinkLevel, ThinkLevel, ThinkingCatalogEntry } from "./thinking.shared.js";
export {
  isSessionDefaultDirectiveValue,
  normalizeElevatedLevel,
  normalizeFastMode,
  normalizeReasoningLevel,
  normalizeTraceLevel,
  normalizeThinkLevel,
  normalizeUsageDisplay,
  normalizeVerboseLevel,
  resolveEffectiveResponseUsage,
  resolveResponseUsageMode,
} from "./thinking.shared.js";
export type {
  ElevatedLevel,
  FastMode,
  ReasoningLevel,
  TraceLevel,
  ThinkLevel,
  ThinkingCatalogEntry,
  VerboseLevel,
} from "./thinking.shared.js";

/** UI-facing thinking level option. */
type ThinkingLevelOption = {
  id: ThinkLevel;
  label: string;
};

type RankedThinkingLevelOption = ThinkingLevelOption & {
  rank: number;
};

type ResolvedThinkingProfile = {
  levels: RankedThinkingLevelOption[];
  defaultLevel?: ThinkLevel | null;
  requestedDefaultLevel?: ProviderThinkingProfile["requestedDefaultLevel"];
};

function buildCatalogModelKey(provider: string, model: string, legacy = false): string {
  const providerId = normalizeProviderId(provider);
  const modelId = model.trim();
  return JSON.stringify([providerId, legacy ? legacyModelKey(providerId, modelId) : modelId]);
}

type ThinkingCatalogQuery = {
  provider?: string | null;
  model?: string | null;
};

type ThinkingProfileParams = ThinkingCatalogQuery & {
  catalog?: ThinkingCatalogEntry[];
  catalogResolver?: ThinkingCatalogResolver;
  agentRuntime?: string | null;
  configuredReasoning?: boolean;
  preparedModelProfile?: PreparedCandidateModelProfile;
  providerPolicySource?: ProviderThinkingPolicySource;
};

export type ThinkingCatalogResolver = (
  params: ThinkingCatalogQuery,
) => ThinkingCatalogEntry | undefined;

function resolveThinkingCatalogKeys(params: ThinkingCatalogQuery) {
  const providerRaw = normalizeOptionalString(params.provider);
  const normalizedProvider = providerRaw ? normalizeProviderId(providerRaw) : "";
  const modelId = normalizeOptionalString(params.model) ?? "";
  return normalizedProvider && modelId
    ? {
        literal: buildCatalogModelKey(normalizedProvider, modelId),
        legacy: buildCatalogModelKey(normalizedProvider, modelId, true),
      }
    : undefined;
}

/** Indexes one prepared catalog while retaining its first matching row and policy owner. */
export function createThinkingCatalogResolver(
  catalog: readonly ThinkingCatalogEntry[],
): ThinkingCatalogResolver {
  const byKey = indexFirstByKey(catalog, (entry) => buildCatalogModelKey(entry.provider, entry.id));
  const byLegacyKey = indexFirstByKey(catalog, (entry) =>
    buildCatalogModelKey(entry.provider, entry.id, true),
  );
  return (params) => {
    const keys = resolveThinkingCatalogKeys(params);
    return keys === undefined
      ? undefined
      : (byKey.get(keys.literal) ?? byLegacyKey.get(keys.legacy));
  };
}

function resolveThinkingCatalogEntry(
  params: ThinkingProfileParams,
): ThinkingCatalogEntry | undefined {
  if (params.catalogResolver) {
    return params.catalogResolver(params);
  }
  const keys = resolveThinkingCatalogKeys(params);
  if (keys === undefined) {
    return undefined;
  }
  // Older catalog rows may include their provider prefix. Match them only after literal
  // identity, and stay within the same provider so aliases cannot borrow capabilities.
  return (
    params.catalog?.find(
      (entry) => buildCatalogModelKey(entry.provider, entry.id) === keys.literal,
    ) ??
    params.catalog?.find(
      (entry) => buildCatalogModelKey(entry.provider, entry.id, true) === keys.legacy,
    )
  );
}

function normalizeThinkingProfile(
  profile: ProviderThinkingProfile,
  thinkingLevelMap: ThinkingCatalogEntry["thinkingLevelMap"],
  mappedLevels: readonly ("xhigh" | "max")[] = [],
): ResolvedThinkingProfile {
  const byId = new Map<ThinkLevel, RankedThinkingLevelOption>();
  for (const raw of profile.levels) {
    const id = normalizeThinkLevel(raw.id);
    // Only `compat.hyperThinking` offers the harness-only Hyper mode.
    if (!id || id === "persistent" || id === "hyper") {
      continue;
    }
    const level = {
      id,
      label: normalizeOptionalString(raw.label) ?? id,
      rank: Number.isFinite(raw.rank) ? (raw.rank as number) : THINKING_LEVEL_RANKS[id],
    };
    if (id === "adaptive" || id === "ultra" || thinkingLevelMap?.[id] !== null) {
      byId.set(id, level);
    }
  }
  const levels = [...byId.values()].toSorted((a, b) => a.rank - b.rank);
  const rawDefaultLevel = profile.defaultLevel
    ? normalizeThinkLevel(profile.defaultLevel)
    : undefined;
  const defaultLevel = rawDefaultLevel && byId.has(rawDefaultLevel) ? rawDefaultLevel : undefined;
  const normalized = { levels, defaultLevel };
  if (profile.levels.length > 0) {
    for (const level of mappedLevels) {
      if (thinkingLevelMap?.[level] !== null) {
        appendProfileLevel(normalized, level);
      }
    }
  }
  return normalized;
}

function buildBaseThinkingProfile(): ResolvedThinkingProfile {
  return {
    levels: BASE_THINKING_LEVELS.map((id) => ({
      id,
      label: id,
      rank: THINKING_LEVEL_RANKS[id],
    })),
    defaultLevel: undefined,
  };
}

function appendProfileLevel(profile: ResolvedThinkingProfile, id: ThinkLevel, label: string = id) {
  if (profile.levels.some((level) => level.id === id)) {
    return;
  }
  profile.levels.push({ id, label, rank: THINKING_LEVEL_RANKS[id] });
  profile.levels = profile.levels.toSorted((a, b) => a.rank - b.rank);
}

function appendCatalogAdvancedThinkingLevels(
  profile: ResolvedThinkingProfile,
  compat: ThinkingCatalogEntry["compat"],
  thinkingLevelMap: ThinkingCatalogEntry["thinkingLevelMap"],
) {
  if (thinkingLevelMap) {
    for (const level of ["xhigh", "max"] as const) {
      if (thinkingLevelMap[level] !== undefined && thinkingLevelMap[level] !== null) {
        appendProfileLevel(profile, level);
      }
    }
  }
  for (const level of compat?.supportedReasoningEfforts ?? []) {
    if (
      level === "ultra" ||
      ((level === "adaptive" || level === "xhigh" || level === "max") &&
        (level === "adaptive" || thinkingLevelMap?.[level] !== null))
    ) {
      appendProfileLevel(profile, level);
    }
  }
  // A numeric map declares the same advanced ladder as a declared effort list.
  for (const [level, effort] of Object.entries(compat?.numericReasoningEfforts ?? {})) {
    const normalized = normalizeThinkLevel(level);
    if (
      typeof effort === "number" &&
      Number.isFinite(effort) &&
      (normalized === "xhigh" || normalized === "max") &&
      thinkingLevelMap?.[normalized] !== null
    ) {
      appendProfileLevel(profile, normalized);
    }
  }
}

/** Resolve only provider-owned effort choices, before adding harness modes. */
function resolveModelThinkingProfile(
  params: ThinkingProfileParams,
  candidate: ThinkingCatalogEntry | undefined,
): ResolvedThinkingProfile {
  const providerRaw = normalizeOptionalString(params.provider);
  // Prepared catalogs retain the logical model identity and name its runtime policy owner.
  const provider = providerRaw
    ? normalizeProviderId(normalizeOptionalString(candidate?.thinkingPolicyProvider) ?? providerRaw)
    : "";
  if (!provider) {
    return buildBaseThinkingProfile();
  }
  const prepared = params.preparedModelProfile;
  const resolvedModelProfile = prepared?.modelProfile.resolved;
  const runtime = normalizeOptionalLowercaseString(params.agentRuntime);
  const modelId = normalizeOptionalString(params.model) ?? "";
  // Catalog variants can retain the same visible model while changing its backing identity.
  const modelProfileDefaultThinkingLevel =
    resolvedModelProfile &&
    resolvedModelProfile.context.providerId === providerRaw &&
    resolvedModelProfile.context.canonicalModelId === modelId &&
    resolvedModelProfile.context.wireModelId === candidate?.id &&
    resolvedModelProfile.context.runtime === (runtime === "openclaw" ? "embedded" : runtime) &&
    prepared?.catalogCanonicalModelId === readStringValue(candidate?.params?.canonicalModelId)
      ? resolvedModelProfile.common?.behavior?.chat?.defaults?.reasoning?.level
      : undefined;
  const context = {
    provider,
    modelId,
    agentRuntime: params.agentRuntime,
    ...(modelProfileDefaultThinkingLevel !== undefined ? { modelProfileDefaultThinkingLevel } : {}),
    api: candidate?.api,
    baseUrl: candidate?.baseUrl,
    reasoning: params.configuredReasoning ?? candidate?.configuredReasoning ?? candidate?.reasoning,
    thinkingLevelMap: candidate?.thinkingLevelMap,
    ...(candidate?.params ? { params: candidate.params } : {}),
    compat: candidate?.compat,
  };
  const compat = context.compat;
  // A row that sets `compat.defaultThinkingLevel` or `compat.thinkingLevels` owns its profile;
  // provider hooks only cover rows without them.
  const rowDefaultLevel = compat?.defaultThinkingLevel
    ? normalizeThinkLevel(compat.defaultThinkingLevel)
    : undefined;
  const rowLevels = compat?.thinkingLevels?.flatMap((level) => normalizeThinkLevel(level) ?? []);
  const rowOwned = rowDefaultLevel !== undefined || (rowLevels?.length ?? 0) > 0;
  const providerProfileParams = {
    provider,
    context,
    ...(candidate ? { catalogEntry: candidate } : {}),
  };
  const providerProfile = rowOwned
    ? undefined
    : typeof params.providerPolicySource === "object"
      ? resolveEffectiveThinkingProfile(providerProfileParams, {
          registry: params.providerPolicySource,
        })
      : params.providerPolicySource === "active"
        ? resolveEffectiveThinkingProfile(providerProfileParams, {
            allowPublicArtifactFallback: false,
          })
        : resolveEffectiveThinkingProfile(providerProfileParams);
  // Any anthropic-messages catalog row routes through the canonical Claude
  // resolver: Claude families get the proper profile (incl. xhigh/adaptive/max);
  // non-Claude models on the anthropic-messages transport collapse to the Claude
  // base set, deliberately bypassing the later compat-driven xhigh upgrade —
  // anthropic-messages does not carry a generic xhigh contract.
  const anthropicMessagesProfile =
    !rowOwned && context.api === "anthropic-messages"
      ? resolveClaudeThinkingProfile(context.modelId, context.params, {
          includeNativeMax: true,
        })
      : undefined;
  const pluginProfile = providerProfile ?? anthropicMessagesProfile;
  const mappedLevels =
    !runtime || runtime === "auto" || runtime === "openclaw"
      ? listMappedModelThinkingLevels(context).filter(
          (level) => level === "xhigh" || level === "max",
        )
      : [];
  if (
    pluginProfile &&
    (context.reasoning !== false || pluginProfile.preserveWhenCatalogReasoningFalse === true)
  ) {
    const normalized = normalizeThinkingProfile(
      pluginProfile,
      context.thinkingLevelMap,
      mappedLevels,
    );
    const requestedDefaultLevel =
      modelProfileDefaultThinkingLevel === undefined
        ? undefined
        : normalizeThinkLevel(providerProfile?.requestedDefaultLevel);
    return requestedDefaultLevel === undefined || !isProviderThinkLevel(requestedDefaultLevel)
      ? normalized
      : { ...normalized, requestedDefaultLevel };
  }
  if (context.reasoning === false && compat?.thinkingRequired !== true) {
    return {
      levels: [{ id: "off", label: "off", rank: THINKING_LEVEL_RANKS.off }],
      defaultLevel: "off",
    };
  }

  // An explicit row ladder replaces the one derived from the map and efforts.
  const profile = rowLevels?.length
    ? {
        levels: rowLevels.map((id) => ({ id, label: id, rank: THINKING_LEVEL_RANKS[id] })),
        defaultLevel: undefined,
      }
    : buildBaseThinkingProfile();
  if (!rowLevels?.length) {
    appendCatalogAdvancedThinkingLevels(profile, compat, context.thinkingLevelMap);
  }
  if (compat?.adaptiveThinking) {
    appendProfileLevel(profile, "adaptive");
  }
  for (const level of profile.levels) {
    level.label = compat?.thinkingLevelLabels?.[level.id] ?? level.id;
  }
  profile.defaultLevel = rowDefaultLevel;
  // A stated ladder is the whole offer: mapped wire aliases stay usable but hidden.
  const normalized = normalizeThinkingProfile(
    profile,
    context.thinkingLevelMap,
    rowLevels?.length ? [] : mappedLevels,
  );
  // Only the selected row's admitted source lets a prepared profile replace its default intent.
  // Keep the row's offered levels and let selection perform the existing execution clamp.
  const requestedDefaultLevel =
    rowOwned &&
    hasProfileDefaultOrigin(compat) &&
    normalized.levels.some(({ id }) => isProviderThinkLevel(id))
      ? normalizeThinkLevel(modelProfileDefaultThinkingLevel)
      : undefined;
  return requestedDefaultLevel === undefined || !isProviderThinkLevel(requestedDefaultLevel)
    ? normalized
    : { ...normalized, requestedDefaultLevel };
}

/** Ultra and Hyper are harness modes, independent of a model's native reasoning controls. */
export function resolveThinkingProfile(params: ThinkingProfileParams): ResolvedThinkingProfile {
  const model = resolveThinkingCatalogEntry(params);
  const profile = resolveModelThinkingProfile(params, model);
  const runtime = normalizeOptionalLowercaseString(params.agentRuntime);
  const hostUltra = runtime === "openclaw" || runtime === "auto" || runtime === "claude-cli";
  // Codex owns Ultra inference and cannot omit effort for an empty native ladder.
  const nativeUltra =
    runtime === "codex" && profile.levels.some(({ id }) => id !== "off" && id !== "ultra");
  if (hostUltra || nativeUltra) {
    appendProfileLevel(profile, "ultra");
  }
  if (
    model &&
    params.configuredReasoning !== false &&
    model.configuredReasoning !== false &&
    model.reasoning !== false &&
    model.compat?.supportsReasoningEffort !== false &&
    (runtime === "codex"
      ? model.compat?.supportedReasoningEfforts?.includes("persistent")
      : runtime === "openclaw" &&
        model.compat?.thinkingLevels?.includes("persistent") &&
        supportsNativeOpenAIResponsesEndpoint({
          provider: model.provider,
          api: model.api ?? "",
          baseUrl: model.baseUrl,
        }))
  ) {
    appendProfileLevel(profile, "persistent");
  }
  // Hyper guidance comes from the host harness, so only Ultra hosts offer it to declaring models.
  if (hostUltra && model?.compat?.hyperThinking === true) {
    appendProfileLevel(profile, "hyper", model.compat.thinkingLevelLabels?.hyper ?? "hyper");
  }
  return profile;
}

/** Lower harness-only Ultra and Hyper at a provider boundary without inventing native effort. */
export function resolveProviderThinkingLevel(
  params: Omit<ThinkingProfileParams, "catalog"> & {
    catalog?: (ThinkingCatalogEntry | Model)[];
    level?: ThinkLevel;
  },
): ProviderThinkLevel | undefined {
  if (params.level === "persistent") {
    return undefined;
  }
  if (params.level !== "ultra" && params.level !== "hyper") {
    return params.level;
  }
  const catalog = params.catalog?.map(({ compat, ...entry }) => ({
    ...entry,
    // Transport-only compatibility (for example Anthropic cache controls) is
    // not thinking metadata. Preserve every declared thinking capability.
    compat:
      compat &&
      ("thinkingFormat" in compat ||
        "supportsReasoningEffort" in compat ||
        "supportedReasoningEfforts" in compat ||
        "reasoningEffortMap" in compat ||
        "thinkingLevels" in compat ||
        "defaultThinkingLevel" in compat ||
        "numericReasoningEfforts" in compat)
        ? compat
        : undefined,
  }));
  const query = { ...params, catalog };
  const profile = resolveModelThinkingProfile(query, resolveThinkingCatalogEntry(query));
  return profile.levels
    .filter((entry): entry is RankedThinkingLevelOption & { id: ProviderThinkLevel } =>
      isProviderThinkLevel(entry.id),
    )
    .toSorted((a, b) => b.rank - a.rank)[0]?.id;
}

/** List thinking level ids supported by provider/model. */
export function listThinkingLevels(
  provider?: string | null,
  model?: string | null,
  catalog?: ThinkingCatalogEntry[],
  agentRuntime?: string | null,
): ThinkLevel[] {
  const profile = resolveThinkingProfile({ provider, model, catalog, agentRuntime });
  return profile.levels.map((level) => level.id);
}

/** List labeled thinking level options supported by provider/model. */
export function listThinkingLevelOptions(
  provider?: string | null,
  model?: string | null,
  catalog?: ThinkingCatalogEntry[],
  agentRuntime?: string | null,
): ThinkingLevelOption[] {
  const profile = resolveThinkingProfile({ provider, model, catalog, agentRuntime });
  return profile.levels.map(({ id, label }) => ({ id, label }));
}

/** List display labels for thinking levels supported by provider/model. */
export function listThinkingLevelLabels(
  provider?: string | null,
  model?: string | null,
  catalog?: ThinkingCatalogEntry[],
  agentRuntime?: string | null,
): string[] {
  return resolveThinkingProfile({ provider, model, catalog, agentRuntime }).levels.map(
    ({ label }) => label,
  );
}

/** Format supported thinking level labels for command/status output. */
export function formatThinkingLevels(
  provider?: string | null,
  model?: string | null,
  separator = ", ",
  catalog?: ThinkingCatalogEntry[],
  agentRuntime?: string | null,
): string {
  return listThinkingLevelLabels(provider, model, catalog, agentRuntime).join(separator);
}

/** Resolve the default thinking level for a provider/model pair. */
export function resolveThinkingDefaultForModel(
  params: Omit<ThinkingProfileParams, "provider" | "model" | "configuredReasoning"> & {
    provider: string;
    model: string;
  },
): ThinkLevel {
  return resolveThinkingSelectionForModel(params).requestedLevel;
}

/** Resolve intent, support, and execution level from one selected model profile. */
export function resolveThinkingSelectionForModel(
  params: ThinkingProfileParams & { level?: ThinkLevel },
): {
  requestedLevel: ThinkLevel;
  level: ThinkLevel;
  supported: boolean;
  requestedProfileDefault?: true;
} {
  const candidate = resolveThinkingCatalogEntry(params);
  const profile = resolveThinkingProfile({
    ...params,
    catalogResolver: () => candidate,
  });
  const profileDefault = params.level === undefined ? profile.requestedDefaultLevel : undefined;
  const requestedLevel =
    params.level ??
    profileDefault ??
    profile.defaultLevel ??
    (candidate?.reasoning ? resolveSupportedThinkingLevelFromProfile(profile, "medium") : "off");
  return {
    requestedLevel,
    level: resolveSupportedThinkingLevelFromProfile(profile, requestedLevel),
    // An empty profile may remap Off to Off without admitting it as a valid choice.
    supported: profile.levels.some((entry) => entry.id === requestedLevel),
    ...(profileDefault !== undefined ? { requestedProfileDefault: true } : {}),
  };
}

/** Return whether a specific thinking level is supported by provider/model. */
export function isThinkingLevelSupported(
  params: Omit<ThinkingProfileParams, "catalogResolver" | "providerPolicySource"> & {
    level: ThinkLevel;
  },
): boolean {
  return resolveThinkingSelectionForModel(params).supported;
}

export function resolveSupportedThinkingLevelFromProfile(
  profile: ResolvedThinkingProfile,
  level: ThinkLevel,
): ThinkLevel {
  if (profile.levels.some((entry) => entry.id === level)) {
    return level;
  }
  if (level === "persistent") {
    return profile.defaultLevel ?? "off";
  }
  if (level === "adaptive" && profile.defaultLevel && profile.defaultLevel !== "off") {
    return profile.defaultLevel;
  }
  const requestedRank = THINKING_LEVEL_RANKS[level];
  // A fallback or default must never opt into proactive orchestration or Hyper.
  const ranked = profile.levels
    .filter((entry) => isProviderThinkLevel(entry.id))
    .toSorted((a, b) => b.rank - a.rank);
  return (
    ranked.find((entry) => entry.id !== "off" && entry.rank <= requestedRank)?.id ??
    ranked.findLast((entry) => entry.id !== "off")?.id ??
    "off"
  );
}

/** Clamp a requested thinking level to the closest supported provider/model level. */
export function resolveSupportedThinkingLevel(
  params: ThinkingProfileParams & { level: ThinkLevel },
): ThinkLevel {
  return resolveThinkingSelectionForModel(params).level;
}
