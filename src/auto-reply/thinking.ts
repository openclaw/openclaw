import {
  hasPersistentReasoningRoute,
  supportsNativeOpenAIResponsesEndpoint,
} from "@openclaw/ai/internal/openai-responses-payload-policy";
import {
  requiresClaudeMandatoryAdaptiveThinking,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
} from "@openclaw/llm-core/model-contracts/anthropic";
import {
  listDeclaredModelThinkingLevels,
  listMappedAdvancedThinkingLevels,
} from "@openclaw/model-catalog-core/model-catalog-types";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import { resolveModelSizeClass } from "../agents/model-profile-size.js";
import type { PreparedCandidateModelProfile } from "../agents/model-profile.types.js";
import { THINKING_COMPAT_FIELDS } from "../agents/model-thinking-compat.js";
import type { Model } from "../llm/types.js";
import { resolveClaudeThinkingProfile } from "../plugins/provider-claude-thinking.js";
import {
  hasProfileDefaultOrigin,
  isCatalogOnlyProfileDefault,
} from "../plugins/provider-manifest-defaults.js";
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
  selectSupportedThinkingLevelFromRankedLevels,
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

type ThinkingLevelOption = {
  id: ThinkLevel;
  label: string;
};

type RankedThinkingLevelOption = ThinkingLevelOption & {
  rank: number;
  fallback?: true;
};

type ResolvedThinkingProfile = {
  levels: RankedThinkingLevelOption[];
  foregroundOffHandoff?: true;
  retryOnLevel?: ProviderThinkLevel;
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
  profile: Omit<ProviderThinkingProfile, "levels"> & {
    levels: ReadonlyArray<ProviderThinkingProfile["levels"][number] & { fallback?: true }>;
  },
  thinkingLevelMap: ThinkingCatalogEntry["thinkingLevelMap"],
  mappedLevels: readonly ("xhigh" | "max")[] = [],
): ResolvedThinkingProfile {
  const byId = new Map<ThinkLevel, RankedThinkingLevelOption>();
  for (const raw of profile.levels) {
    const id = normalizeThinkLevel(raw.id);
    if (!id || id === "persistent") {
      continue;
    }
    const level: RankedThinkingLevelOption = {
      id,
      label: normalizeOptionalString(raw.label) ?? id,
      rank: Number.isFinite(raw.rank) ? (raw.rank as number) : THINKING_LEVEL_RANKS[id],
      ...(raw.fallback ? { fallback: true as const } : {}),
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
      fallback: true as const,
    })),
    defaultLevel: undefined,
  };
}

function appendProfileLevel(profile: ResolvedThinkingProfile, id: ThinkLevel) {
  if (profile.levels.some((level) => level.id === id)) {
    return;
  }
  profile.levels.push({ id, label: id, rank: THINKING_LEVEL_RANKS[id] });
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
}

function resolveModelThinkingProfile(
  params: ThinkingProfileParams,
  candidate: ThinkingCatalogEntry | undefined,
): ResolvedThinkingProfile {
  const providerRaw = normalizeOptionalString(params.provider);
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
  const modelProfileDefaultThinkingLevel =
    resolvedModelProfile &&
    resolvedModelProfile.context.providerId === providerRaw &&
    resolvedModelProfile.context.canonicalModelId === modelId &&
    resolvedModelProfile.context.wireModelId === candidate?.id &&
    resolvedModelProfile.context.modelSizeClass ===
      resolveModelSizeClass(resolvedModelProfile.context.runtime, candidate) &&
    resolvedModelProfile.context.runtime === (runtime === "openclaw" ? "embedded" : runtime) &&
    prepared?.catalogCanonicalModelId === readStringValue(candidate?.params?.canonicalModelId)
      ? resolvedModelProfile.common?.behavior?.chat?.defaults?.reasoning?.level
      : undefined;
  const context = {
    provider,
    modelId,
    agentRuntime: params.agentRuntime,
    ...(resolvedModelProfile && modelProfileDefaultThinkingLevel !== undefined
      ? { modelProfileId: resolvedModelProfile.profileId, modelProfileDefaultThinkingLevel }
      : {}),
    api: candidate?.api,
    baseUrl: candidate?.baseUrl,
    reasoning: params.configuredReasoning ?? candidate?.configuredReasoning ?? candidate?.reasoning,
    thinkingLevelMap: candidate?.thinkingLevelMap,
    ...(candidate?.catalogReasoningEfforts ? { catalogReasoningEfforts: true } : {}),
    ...(candidate?.params ? { params: candidate.params } : {}),
    compat: candidate?.compat,
  };
  const compat = context.compat;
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
  const pluginProfile =
    providerProfile ??
    (!rowOwned && context.api === "anthropic-messages"
      ? resolveClaudeThinkingProfile(context.modelId, context.params, {
          includeNativeMax: true,
        })
      : undefined);
  const mappedLevels =
    !runtime || runtime === "auto" || runtime === "openclaw"
      ? listMappedAdvancedThinkingLevels(context)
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
    const authoredOffEffort = context.thinkingLevelMap?.off;
    if (
      !providerProfile &&
      compat?.thinkingRequired !== true &&
      (authoredOffEffort === undefined || authoredOffEffort === "off") &&
      candidate?.api === "anthropic-messages" &&
      !requiresClaudeMandatoryAdaptiveThinking(candidate) &&
      (resolveClaudeSonnet5ModelIdentity(candidate) !== undefined ||
        resolveClaudeOpus5ModelIdentity(candidate) !== undefined)
    ) {
      normalized.foregroundOffHandoff = true;
    }
    // Only a provider's binary offer makes "on" a retry alias. Catalog
    // display labels and account filtering cannot turn a scalar into a switch.
    const choice = pluginProfile.levels.find(({ id }) => id !== "off");
    if (
      choice?.label === "on" &&
      isProviderThinkLevel(choice.id) &&
      pluginProfile.levels.every(({ id }) => id === "off" || id === choice.id)
    ) {
      normalized.retryOnLevel = choice.id;
    }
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

  const profile: ResolvedThinkingProfile = rowLevels?.length
    ? {
        levels: rowLevels.map((id) => ({ id, label: id, rank: THINKING_LEVEL_RANKS[id] })),
        defaultLevel: undefined,
      }
    : buildBaseThinkingProfile();
  if (!rowLevels?.length) {
    appendCatalogAdvancedThinkingLevels(profile, compat, context.thinkingLevelMap);
    const declared = new Set<string>([
      ...(rowDefaultLevel ? [rowDefaultLevel] : []),
      ...listDeclaredModelThinkingLevels(context),
    ]);
    for (const level of profile.levels) {
      if (declared.has(level.id) || level.id === "ultra" || level.id === "adaptive") {
        delete level.fallback;
      } else {
        level.fallback = true;
      }
    }
  }
  if (compat?.adaptiveThinking) {
    appendProfileLevel(profile, "adaptive");
  }
  for (const level of profile.levels) {
    level.label = compat?.thinkingLevelLabels?.[level.id] ?? level.id;
  }
  profile.defaultLevel = rowDefaultLevel;
  const normalized = normalizeThinkingProfile(
    profile,
    context.thinkingLevelMap,
    rowLevels?.length ? [] : mappedLevels,
  );
  const excludedAutomaticDefault =
    resolvedModelProfile?.selection.source === "model" &&
    rowDefaultLevel !== undefined &&
    rowDefaultLevel === modelProfileDefaultThinkingLevel &&
    isProviderThinkLevel(rowDefaultLevel) &&
    rowDefaultLevel !== "adaptive" &&
    context.thinkingLevelMap?.[rowDefaultLevel] === null &&
    (rowDefaultLevel === "off" ||
      // A catalog-only preference follows the row's optional effort list.
      // Keep the supported request for status and admission even when clamping
      // would produce the same execution level.
      (rowLevels?.length &&
        compat?.thinkingRequired !== true &&
        isCatalogOnlyProfileDefault(compat)) ||
      resolveSupportedThinkingLevelFromProfile(normalized, rowDefaultLevel) !==
        resolveCatalogThinkingDefault(normalized, candidate));
  const requestedDefaultLevel =
    rowOwned &&
    !excludedAutomaticDefault &&
    hasProfileDefaultOrigin(compat) &&
    normalized.levels.some(({ id }) => isProviderThinkLevel(id))
      ? normalizeThinkLevel(modelProfileDefaultThinkingLevel)
      : undefined;
  return requestedDefaultLevel === undefined || !isProviderThinkLevel(requestedDefaultLevel)
    ? normalized
    : { ...normalized, requestedDefaultLevel };
}

export function resolveThinkingProfile(params: ThinkingProfileParams): ResolvedThinkingProfile {
  return resolveThinkingProfileForEntry(params, resolveThinkingCatalogEntry(params));
}

function resolveThinkingProfileForEntry(
  params: ThinkingProfileParams,
  model: ThinkingCatalogEntry | undefined,
): ResolvedThinkingProfile {
  const profile = resolveModelThinkingProfile(params, model);
  const runtime = normalizeOptionalLowercaseString(params.agentRuntime);
  const hostUltra = runtime === "openclaw" || runtime === "auto" || runtime === "claude-cli";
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
        (hasPersistentReasoningRoute(model) ||
          supportsNativeOpenAIResponsesEndpoint({
            provider: model.provider,
            api: model.api ?? "",
            baseUrl: model.baseUrl,
          })))
  ) {
    appendProfileLevel(profile, "persistent");
  }
  return profile;
}

function hasThinkingCompat(
  compat: ThinkingCatalogEntry["compat"] | Model["compat"],
): compat is NonNullable<ThinkingCatalogEntry["compat"]> {
  return compat != null && THINKING_COMPAT_FIELDS.some((field) => field in compat);
}

export function toThinkingCatalogEntry({
  compat,
  ...entry
}: ThinkingCatalogEntry | Model): ThinkingCatalogEntry {
  return { ...entry, compat: hasThinkingCompat(compat) ? compat : undefined };
}

export function resolveProviderThinkingLevel(
  params: Omit<ThinkingProfileParams, "catalog"> & {
    catalog?: (ThinkingCatalogEntry | Model)[];
    level?: ThinkLevel;
  },
): ProviderThinkLevel | undefined {
  return projectProviderLevel(params.level, () => {
    const query = { ...params, catalog: params.catalog?.map(toThinkingCatalogEntry) };
    return resolveModelThinkingProfile(query, resolveThinkingCatalogEntry(query));
  });
}

function projectProviderLevel(
  level: ThinkLevel | undefined,
  readProfile: () => ResolvedThinkingProfile,
): ProviderThinkLevel | undefined {
  if (level !== "ultra") {
    return level === "persistent" ? undefined : level;
  }
  const profile = readProfile();
  return profile.levels
    .filter((entry): entry is RankedThinkingLevelOption & { id: ProviderThinkLevel } =>
      isProviderThinkLevel(entry.id),
    )
    .toSorted((a, b) => b.rank - a.rank)[0]?.id;
}

export function listThinkingLevels(
  provider?: string | null,
  model?: string | null,
  catalog?: ThinkingCatalogEntry[],
  agentRuntime?: string | null,
): ThinkLevel[] {
  const profile = resolveThinkingProfile({ provider, model, catalog, agentRuntime });
  return profile.levels.map((level) => level.id);
}

export function listThinkingLevelOptions(
  provider?: string | null,
  model?: string | null,
  catalog?: ThinkingCatalogEntry[],
  agentRuntime?: string | null,
): ThinkingLevelOption[] {
  const profile = resolveThinkingProfile({ provider, model, catalog, agentRuntime });
  return profile.levels.map(({ id, label }) => ({ id, label }));
}

export function listThinkingLevelLabels(
  provider?: string | null,
  model?: string | null,
  catalog?: ThinkingCatalogEntry[],
  agentRuntime?: string | null,
): string[] {
  return prepareThinkingPolicy({ provider, model, catalog, agentRuntime }).labels();
}

export function formatThinkingLevels(
  provider?: string | null,
  model?: string | null,
  separator = ", ",
  catalog?: ThinkingCatalogEntry[],
  agentRuntime?: string | null,
): string {
  return listThinkingLevelLabels(provider, model, catalog, agentRuntime).join(separator);
}

export function resolveThinkingDefaultForModel(
  params: Omit<ThinkingProfileParams, "provider" | "model" | "configuredReasoning"> & {
    provider: string;
    model: string;
  },
): ThinkLevel {
  return resolveThinkingSelectionForModel(params).requestedLevel;
}

function resolveCatalogThinkingDefault(
  profile: ResolvedThinkingProfile,
  candidate: ThinkingCatalogEntry | undefined,
): ThinkLevel {
  return (
    profile.defaultLevel ??
    (candidate?.reasoning ? resolveSupportedThinkingLevelFromProfile(profile, "medium") : "off")
  );
}

export function resolveThinkingDefaultFromProfile(
  profile: ResolvedThinkingProfile,
  candidate: ThinkingCatalogEntry | undefined,
): ThinkLevel {
  return profile.requestedDefaultLevel ?? resolveCatalogThinkingDefault(profile, candidate);
}

export function prepareThinkingPolicy(params: ThinkingProfileParams) {
  const candidate = resolveThinkingCatalogEntry(params);
  const profile = resolveThinkingProfileForEntry(params, candidate);
  const defaultLevel = resolveThinkingDefaultFromProfile(profile, candidate);
  const supports = (level: ThinkLevel) => profile.levels.some((entry) => entry.id === level);
  return {
    supports,
    retryOnLevel: profile.retryOnLevel,
    providerLevel: (level?: ThinkLevel) => projectProviderLevel(level, () => profile),
    canRetry: (level: ThinkLevel) =>
      !(level === "off" && candidate?.compat?.thinkingRequired) && supports(level),
    labels: () => profile.levels.map(({ label }) => label),
    select(level?: ThinkLevel, options?: { foregroundExplicitOff?: true }) {
      const requestedLevel = level ?? defaultLevel;
      return {
        requestedLevel,
        level:
          options?.foregroundExplicitOff && level === "off" && profile.foregroundOffHandoff
            ? level
            : resolveSupportedThinkingLevelFromProfile(profile, requestedLevel),
        supported: supports(requestedLevel),
        ...(level === undefined && profile.requestedDefaultLevel !== undefined
          ? { requestedProfileDefault: true as const }
          : {}),
      };
    },
  };
}

export function resolveThinkingSelectionForModel(
  params: ThinkingProfileParams & { level?: ThinkLevel },
) {
  return prepareThinkingPolicy(params).select(params.level);
}

export function isThinkingLevelSupported(
  params: Omit<ThinkingProfileParams, "catalogResolver" | "providerPolicySource"> & {
    level: ThinkLevel;
  },
): boolean {
  return prepareThinkingPolicy(params).supports(params.level);
}

export function resolveSupportedThinkingLevelFromProfile(
  profile: ResolvedThinkingProfile,
  level: ThinkLevel,
): ThinkLevel {
  return selectSupportedThinkingLevelFromRankedLevels({
    levels: profile.levels,
    level,
    defaultLevel: profile.defaultLevel,
  });
}

export function resolveSupportedThinkingLevel(
  params: ThinkingProfileParams & { level: ThinkLevel },
): ThinkLevel {
  return resolveThinkingSelectionForModel(params).level;
}
