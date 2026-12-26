import { isDeepStrictEqual } from "node:util";
import { normalizeConfiguredProviderCatalogModelId } from "@openclaw/model-catalog-core/provider-model-id-normalization";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  getConfigModelIdNormalizationPolicies,
  getProviderModelId,
  recordConfigModelIdNormalizationPolicies,
  selectConfiguredProviderModelRows,
} from "./model-provider-rows.js";
import { providerEndpointsMatch, resolveEndpointProviderId } from "./provider-endpoint-identity.js";
import { projectRuntimeChangesOntoSource } from "./runtime-value-projection.js";
import type { AgentModelEntryConfig } from "./types.agent-defaults.js";
import type { AgentModelConfig } from "./types.agents-shared.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "./types.models.js";
import type { OpenClawConfig } from "./types.openclaw.js";

export { projectRuntimeChangesOntoSource } from "./runtime-value-projection.js";

type AgentModelFields = {
  model?: AgentModelConfig;
  models?: Record<string, AgentModelEntryConfig>;
};

function rewriteProviderModelRef(ref: string, renames: ReadonlyMap<string, string>): string {
  const slash = ref.indexOf("/");
  if (slash <= 0) {
    return ref;
  }
  const renamed = renames.get(ref.slice(0, slash));
  return renamed ? `${renamed}${ref.slice(slash)}` : ref;
}

function rewriteModelSelectionField(
  candidateValue: AgentModelConfig | undefined,
  baseValue: AgentModelConfig | undefined,
  renames: ReadonlyMap<string, string>,
): AgentModelConfig | undefined {
  if (candidateValue === undefined || isDeepStrictEqual(candidateValue, baseValue)) {
    return candidateValue;
  }
  if (typeof candidateValue === "string") {
    return rewriteProviderModelRef(candidateValue, renames);
  }
  if (!isRecord(candidateValue)) {
    return candidateValue;
  }
  const baseRecord = isRecord(baseValue) ? baseValue : undefined;
  const next = { ...candidateValue };
  if (typeof next.primary === "string" && next.primary !== baseRecord?.primary) {
    next.primary = rewriteProviderModelRef(next.primary, renames);
  }
  if (Array.isArray(next.fallbacks) && !isDeepStrictEqual(next.fallbacks, baseRecord?.fallbacks)) {
    const baseFallbacks = Array.isArray(baseRecord?.fallbacks)
      ? new Set(baseRecord.fallbacks)
      : undefined;
    next.fallbacks = next.fallbacks.map((entry) =>
      typeof entry === "string" && !baseFallbacks?.has(entry)
        ? rewriteProviderModelRef(entry, renames)
        : entry,
    );
  }
  return next;
}

function rewriteModelMapField(
  candidateModels: Record<string, AgentModelEntryConfig> | undefined,
  baseModels: Record<string, AgentModelEntryConfig> | undefined,
  renames: ReadonlyMap<string, string>,
): Record<string, AgentModelEntryConfig> | undefined {
  if (!isRecord(candidateModels) || isDeepStrictEqual(candidateModels, baseModels)) {
    return candidateModels;
  }
  const baseRecord = isRecord(baseModels) ? baseModels : {};
  const next: Record<string, AgentModelEntryConfig> = {};
  for (const [key, value] of Object.entries(candidateModels)) {
    const nextKey = Object.hasOwn(baseRecord, key) ? key : rewriteProviderModelRef(key, renames);
    next[nextKey] = value;
  }
  return next;
}

function rewriteAgentEntryModelRefs<T extends AgentModelFields>(
  candidateAgent: T,
  baseAgent: AgentModelFields | undefined,
  renames: ReadonlyMap<string, string>,
): T {
  const next: T = { ...candidateAgent };
  if (Object.hasOwn(next, "model")) {
    next.model = rewriteModelSelectionField(next.model, baseAgent?.model, renames);
  }
  if (Object.hasOwn(next, "models")) {
    next.models = rewriteModelMapField(next.models, baseAgent?.models, renames);
  }
  return next;
}

function resolveConcurrentNewProviderCollisions(
  current: OpenClawConfig,
  base: OpenClawConfig,
  candidate: OpenClawConfig,
): OpenClawConfig {
  const currentProviders = current.models?.providers;
  const candidateProviders = candidate.models?.providers;
  if (!currentProviders || !candidateProviders) {
    return candidate;
  }
  const baseProviders = base.models?.providers;
  const occupied: Record<string, Pick<ModelProviderConfig, "baseUrl"> | undefined> = {
    ...currentProviders,
  };
  for (const [id, provider] of Object.entries(candidateProviders)) {
    if (!occupied[id]) {
      occupied[id] = provider;
    }
  }
  const renames = new Map<string, string>();
  for (const [id, candidateProvider] of Object.entries(candidateProviders)) {
    if (baseProviders && Object.hasOwn(baseProviders, id)) {
      continue;
    }
    const savedProvider = currentProviders[id];
    if (
      !savedProvider?.baseUrl ||
      !candidateProvider?.baseUrl ||
      providerEndpointsMatch(savedProvider.baseUrl, candidateProvider.baseUrl)
    ) {
      continue;
    }
    const { providerId } = resolveEndpointProviderId({
      providers: occupied,
      requestedId: id,
      baseUrl: candidateProvider.baseUrl,
    });
    if (providerId !== id) {
      renames.set(id, providerId);
      occupied[providerId] = candidateProvider;
    }
  }
  if (renames.size === 0) {
    return candidate;
  }
  const resolved = structuredClone(candidate);
  const nextProviders = resolved.models?.providers;
  if (nextProviders) {
    for (const [fromId, toId] of renames) {
      const moved = nextProviders[fromId];
      if (!moved) {
        continue;
      }
      delete nextProviders[fromId];
      const existingTarget = nextProviders[toId];
      if (existingTarget && Array.isArray(existingTarget.models) && Array.isArray(moved.models)) {
        const movedIds = new Set(
          moved.models.map((row) => getProviderModelId(row)?.trim() ?? row.id),
        );
        nextProviders[toId] = {
          ...existingTarget,
          ...moved,
          models: [
            ...existingTarget.models.filter(
              (row) => !movedIds.has(getProviderModelId(row)?.trim() ?? row.id),
            ),
            ...moved.models,
          ],
        };
      } else {
        nextProviders[toId] = moved;
      }
    }
  }
  if (resolved.agents?.defaults) {
    resolved.agents.defaults = rewriteAgentEntryModelRefs(
      resolved.agents.defaults,
      base.agents?.defaults,
      renames,
    );
  }
  if (resolved.agents?.entries) {
    const baseEntries = base.agents?.entries;
    const nextEntries: NonNullable<NonNullable<OpenClawConfig["agents"]>["entries"]> = {};
    for (const [entryId, entry] of Object.entries(resolved.agents.entries)) {
      nextEntries[entryId] = rewriteAgentEntryModelRefs(entry, baseEntries?.[entryId], renames);
    }
    resolved.agents.entries = nextEntries;
  }
  return resolved;
}

export function projectSetupConfigChanges(
  current: OpenClawConfig,
  base: OpenClawConfig,
  candidate: OpenClawConfig,
): OpenClawConfig {
  const normalizationPolicies =
    getConfigModelIdNormalizationPolicies(base) ??
    getConfigModelIdNormalizationPolicies(current) ??
    getConfigModelIdNormalizationPolicies(candidate);
  const resolvedCandidate = resolveConcurrentNewProviderCollisions(current, base, candidate);
  // SAFETY: All three inputs are typed configs; projection only copies their values at the same paths.
  const next = projectRuntimeChangesOntoSource(current, base, resolvedCandidate) as OpenClawConfig;
  recordConfigModelIdNormalizationPolicies(next, normalizationPolicies);
  for (const [id, provider] of Object.entries(next.models?.providers ?? {})) {
    const savedProvider = current.models?.providers?.[id];
    const saved = savedProvider?.models;
    const before = base.models?.providers?.[id]?.models;
    const after = resolvedCandidate.models?.providers?.[id]?.models;
    if (
      !Array.isArray(saved) ||
      !Array.isArray(after) ||
      !Array.isArray(provider.models) ||
      isDeepStrictEqual(before, after)
    ) {
      continue;
    }
    const normalizeModelId = (rawId: string) =>
      normalizeConfiguredProviderCatalogModelId(id, rawId, normalizationPolicies) || rawId;
    const { selectedRows: savedById } = selectConfiguredProviderModelRows(saved, normalizeModelId);
    const { selectedRows: baseById } = selectConfiguredProviderModelRows(
      Array.isArray(before) ? before : [],
      normalizeModelId,
    );
    const activeIds = new Set<string>();
    provider.models = provider.models.map((row) => {
      const rawId = getProviderModelId(row)?.trim();
      const key = rawId ? normalizeModelId(rawId) : row?.id;
      if (key) {
        activeIds.add(key);
      }
      const source = rawId ? savedById.get(key) : undefined;
      const baseline = rawId ? baseById.get(key) : undefined;
      return source && baseline
        ? (projectRuntimeChangesOntoSource(source, baseline, row) as ModelDefinitionConfig) // SAFETY: Same model ID and field types in all three rows.
        : row;
    });
    const sameEndpoint =
      !savedProvider?.baseUrl ||
      !provider.baseUrl ||
      providerEndpointsMatch(savedProvider.baseUrl, provider.baseUrl);
    for (const [key, model] of savedById) {
      if (!baseById.has(key) && !activeIds.has(key) && (sameEndpoint || Boolean(model.baseUrl))) {
        provider.models.push(structuredClone(model));
        activeIds.add(key);
      }
    }
  }
  return next;
}
