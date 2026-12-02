// Looks up installed plugin index records by normalized scope.
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { compileSafeRegex } from "../security/safe-regex.js";
import { normalizeLowercaseStringSet } from "../shared/normalized-string-set.js";
import { normalizePluginId } from "./config-state.js";
import { hasMissingConfigPathActivationMetadata } from "./installed-plugin-index-config-path-scope.js";
import { getInstalledPluginIndexFacts } from "./installed-plugin-index-facts.js";
import type {
  InstalledPluginIndex,
  InstalledPluginIndexScopeLookup,
} from "./installed-plugin-index-types.js";
import { createPackEntryRecordNormalizer } from "./plugin-manifest-id-normalizer.js";

const PROVIDER_CONTRIBUTION_CONTRACTS = [
  "externalAuthProviders",
  "embeddingProviders",
  "decisionProviders",
  "speechProviders",
  "realtimeTranscriptionProviders",
  "realtimeVoiceProviders",
  "mediaUnderstandingProviders",
  "transcriptSourceProviders",
  // Retain legacy installed indexes until their next normal manifest rebuild.
  "meetingNotesSourceProviders",
  "imageGenerationProviders",
  "videoGenerationProviders",
  "musicGenerationProviders",
  "webFetchProviders",
  "webSearchProviders",
  "workerProviders",
  "storageProviders",
  "usageProviders",
] as const;

type ModelSupportOwner = {
  pluginId: string;
  prefixes: readonly string[];
  patterns: readonly RegExp[];
};

/** A private ownership index shares normalization and duplicate handling across scope kinds. */
function createOwnerLookup() {
  const owners = new Map<string, Set<string>>();
  const resolve = (id: string) => owners.get(normalizeOptionalLowercaseString(id) ?? "");
  return {
    index(pluginId: string, ids: readonly (string | undefined)[]) {
      for (const id of ids) {
        const key = normalizeOptionalLowercaseString(id);
        if (key) {
          const pluginIds = owners.get(key) ?? new Set<string>();
          pluginIds.add(pluginId);
          owners.set(key, pluginIds);
        }
      }
    },
    add: (target: Set<string>, ids: readonly string[]) => {
      for (const id of ids) {
        for (const pluginId of resolve(id) ?? []) {
          target.add(pluginId);
        }
      }
    },
    has: (ids: readonly string[]) => ids.every((id) => resolve(id) !== undefined),
  };
}

function modelSupportOwnerMatches(owner: ModelSupportOwner, modelId: string): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) {
    return false;
  }
  if (owner.prefixes.some((prefix) => trimmed.startsWith(prefix))) {
    return true;
  }
  return owner.patterns.some((pattern) => pattern.test(trimmed));
}

export function createInstalledPluginIndexScopeLookup(
  index: InstalledPluginIndex,
): InstalledPluginIndexScopeLookup {
  const facts = getInstalledPluginIndexFacts(index);
  if (facts?.scopeLookup) {
    return { ...facts.scopeLookup };
  }
  const agentHarnessOwners = createOwnerLookup();
  const channelContributionOwners = createOwnerLookup();
  const directChannelOwners = createOwnerLookup();
  const installedPluginOwners = createOwnerLookup();
  const providerContributionOwners = createOwnerLookup();
  const pluginIdsByLowercase = new Map<string, string>();
  const modelSupportOwners: ModelSupportOwner[] = [];
  for (const plugin of index.plugins) {
    const normalizedPluginId = normalizeOptionalLowercaseString(plugin.pluginId);
    if (normalizedPluginId) {
      pluginIdsByLowercase.set(normalizedPluginId, plugin.pluginId);
      installedPluginOwners.index(plugin.pluginId, [plugin.pluginId]);
    }
    directChannelOwners.index(plugin.pluginId, [plugin.pluginId, plugin.packageChannel?.id]);
    agentHarnessOwners.index(plugin.pluginId, plugin.startup.agentHarnesses);
    channelContributionOwners.index(plugin.pluginId, [
      plugin.pluginId,
      plugin.packageChannel?.id,
      ...(plugin.contributions?.channels ?? []),
      ...(plugin.contributions?.channelConfigs ?? []),
    ]);
    providerContributionOwners.index(plugin.pluginId, [
      plugin.pluginId,
      ...(plugin.contributions?.providers ?? []),
      ...(plugin.contributions?.modelCatalogProviders ?? []),
      ...(plugin.contributions?.autoEnableProviderIds ?? []),
      ...PROVIDER_CONTRIBUTION_CONTRACTS.flatMap(
        (contract) => plugin.contributions?.contracts?.[contract] ?? [],
      ),
    ]);
    modelSupportOwners.push({
      pluginId: plugin.pluginId,
      prefixes: plugin.contributions?.modelSupportPrefixes ?? [],
      patterns: (plugin.contributions?.modelSupportPatterns ?? []).flatMap((pattern) => {
        const regex = compileSafeRegex(pattern, "u");
        return regex ? [regex] : [];
      }),
    });
  }
  const resolvePackId = createPackEntryRecordNormalizer(index.plugins);
  const normalizeInstalledPluginId = (pluginId: string): string => {
    const normalized = resolvePackId?.(normalizePluginId(pluginId)) ?? normalizePluginId(pluginId);
    const lowercase = normalizeOptionalLowercaseString(normalized);
    return lowercase ? (pluginIdsByLowercase.get(lowercase) ?? normalized) : normalized;
  };
  const lookup: InstalledPluginIndexScopeLookup = {
    addAgentHarnessOwners: agentHarnessOwners.add,
    addDirectChannelOwners: directChannelOwners.add,
    addDirectProviderOwners: installedPluginOwners.add,
    addProviderContributionOwners: providerContributionOwners.add,
    addShorthandModelOwners: (target, modelIds) => {
      for (const modelId of modelIds) {
        for (const owner of modelSupportOwners) {
          if (modelSupportOwnerMatches(owner, modelId)) {
            target.add(owner.pluginId);
          }
        }
      }
    },
    canResolveDirectProviderIds: (providerIds, scopePluginIds) => {
      const normalizedScope = normalizeLowercaseStringSet(scopePluginIds);
      return providerIds.every((providerId) => {
        const normalized = normalizeOptionalLowercaseString(providerId);
        return Boolean(
          normalized &&
          (installedPluginOwners.has([normalized]) || normalizedScope.has(normalized)),
        );
      });
    },
    hasChannelContributionOwners: channelContributionOwners.has,
    hasAgentHarnessOwners: agentHarnessOwners.has,
    hasCompleteConfigPathActivationMetadata: () => !hasMissingConfigPathActivationMetadata(index),
    hasDirectChannelOwners: directChannelOwners.has,
    hasInstalledPluginIds: (ids) => installedPluginOwners.has([...ids]),
    hasProviderContributionOwners: providerContributionOwners.has,
    hasShorthandModelOwners: (modelIds) =>
      modelIds.every((modelId) =>
        modelSupportOwners.some((owner) => modelSupportOwnerMatches(owner, modelId)),
      ),
    normalizePluginId: normalizeInstalledPluginId,
  };
  if (facts) {
    // Callers own their method object; immutable maps remain private to these closures.
    facts.scopeLookup = { ...lookup };
  }
  return lookup;
}
