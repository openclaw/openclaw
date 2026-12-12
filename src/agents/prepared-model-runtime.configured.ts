import {
  collectConfiguredModelRefs,
  type ConfiguredModelRef,
} from "@openclaw/model-catalog-core/configured-model-refs";
import {
  buildModelCatalogMergeKey,
  parseModelCatalogRef,
  type ModelCatalogRef,
} from "@openclaw/model-catalog-core/model-catalog-refs";
import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { tryResolveLegacyCompatibilityAgentId } from "../config/legacy.default-agent-owner.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasConfiguredSecretInput } from "../config/types.secrets.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import type { PreparedProviderStaticCatalog } from "../plugins/provider-discovery.js";
import { servingContextDiscoveryModels } from "../plugins/provider-model-compat.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import { resolveProviderRefOwnership } from "../plugins/providers.js";
import { dedupeByKey } from "../shared/dedupe-by-key.js";
import { readAgentDatabaseReadAdmissionRefusal } from "../state/agent-database-admission.js";
import { getOrLoadAgentDeletionJournalStatus } from "../state/agent-deletion-journal-status.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { resolveAgentEntry, toAgentEntriesRecord } from "./agent-scope-config.js";
import {
  listAgentIds,
  resolveAgentDir,
  resolveSubagentSpawnModelFallbacksOverride,
  resolveAgentWorkspaceDir,
} from "./agent-scope.js";
import {
  buildInlineProviderModels,
  completeInlineProviderModel,
  type InlineModelEntry,
} from "./embedded-agent-runner/model.inline-provider.js";
import type { StaticModelIdMatcher } from "./embedded-agent-runner/model.static-id.js";
import { resolveConfiguredModelHarnessRuntime } from "./harness-runtimes.js";
import { resolveLegacyInheritedAuthDir } from "./legacy-inherited-auth-dir.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { resolveModelCandidateChain } from "./model-fallback-candidates.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import {
  resolveDefaultModelForAgent,
  resolveSubagentConfiguredModelSelection,
} from "./model-selection-config.js";
import { resolveConfiguredModelFallbacks } from "./model-selection-resolve.js";
import type {
  PreparedConfiguredRuntimeModel,
  PreparedRuntimeCapabilityModel,
  PreparedModelRuntimeInput,
} from "./prepared-model-runtime.types.js";
import type { AuthStorageData } from "./sessions/auth-storage.js";
import { resolveEffectiveAgentRuntime } from "./thinking-runtime.js";

/** Collects scoped config refs and optional exact selections for a read-only request. */
export function collectPreparedModelRuntimeConfiguredRefs(
  config: OpenClawConfig,
  agentId: string | undefined,
  runtimePluginSelections: PreparedModelRuntimeInput["runtimePluginSelections"] = [],
): ConfiguredModelRef[] {
  const entry = agentId ? resolveAgentEntry(config, agentId) : undefined;
  const refs = collectConfiguredModelRefs(
    agentId
      ? {
          ...config,
          agents: {
            ...(config.agents?.defaults ? { defaults: config.agents.defaults } : {}),
            entries: toAgentEntriesRecord(entry ? [entry] : []),
          },
        }
      : config,
  );
  // Decision profiles select credentials, not catalog identity. Keep other literal
  // model suffixes intact and leave the shared raw-config collector lossless.
  for (const ref of refs) {
    if (ref.capability === "decision") {
      ref.value = splitTrailingAuthProfile(ref.value).model;
    }
  }
  for (const [index, selection] of runtimePluginSelections.entries()) {
    refs.push({
      path: `runtimePluginSelections.${index}`,
      value: `${selection.provider}/${selection.modelId}`,
      kind: "literal",
    });
  }
  return refs;
}

export function collectPreparedModelRuntimeProviderIds(
  config: OpenClawConfig,
  credentials: Readonly<AuthStorageData>,
  includeCredentialProviders: boolean,
  configuredModelRefs: readonly ConfiguredModelRef[] = collectConfiguredModelRefs(config),
  agentId?: string,
): string[] {
  const providerIds = new Set<string>();
  const addProviderId = (value: string) => {
    const providerId = normalizeProviderId(value);
    if (providerId) {
      providerIds.add(providerId);
    }
  };
  if (includeCredentialProviders) {
    for (const providerId of Object.keys(credentials)) {
      addProviderId(providerId);
    }
    for (const [providerId, providerConfig] of Object.entries(config.models?.providers ?? {})) {
      if (
        hasConfiguredSecretInput(providerConfig.apiKey) ||
        (servingContextDiscoveryModels(providerConfig).length > 0 &&
          resolveProviderRefOwnership({ provider: providerId, config }).status === "unowned")
      ) {
        addProviderId(providerId);
      }
    }
  }
  for (const ref of configuredModelRefs) {
    const separator = ref.value.indexOf("/");
    if (separator > 0) {
      addProviderId(ref.value.slice(0, separator));
    }
    if (ref.capability === "decision") {
      continue;
    }
    addProviderId(
      resolveConfiguredModelHarnessRuntime({
        config,
        modelRef: ref.value,
        modelRefKind: ref.kind,
        agentId,
        includeImplicitRuntimePreferences: false,
      }) ?? "",
    );
  }
  return [...providerIds].toSorted((left, right) => left.localeCompare(right));
}

export function collectConfiguredProviderIdsNeedingStaticCatalog(params: {
  config: OpenClawConfig;
  configuredModelRefs?: readonly ConfiguredModelRef[];
  resolveStaticCatalogModel: (lookup: {
    provider: string;
    modelId: string;
  }) => ProviderRuntimeModel | undefined;
  matchesStaticModelId: StaticModelIdMatcher;
}): string[] {
  const providerIds = new Set<string>();
  for (const { value } of params.configuredModelRefs ?? collectConfiguredModelRefs(params.config)) {
    const parsed = parseModelCatalogRef(value);
    if (!parsed) {
      continue;
    }
    const { provider, modelId } = parsed;
    const configuredInline = Object.entries(params.config.models?.providers ?? {}).some(
      ([providerId, providerConfig]) =>
        normalizeProviderId(providerId) === provider &&
        (providerConfig.models ?? []).some((model) =>
          params.matchesStaticModelId({
            candidateId: model.id,
            rowProvider: providerId,
            provider,
            modelId,
          }),
        ),
    );
    if (configuredInline || params.resolveStaticCatalogModel({ provider, modelId })) {
      continue;
    }
    providerIds.add(provider);
  }
  return [...providerIds].toSorted((left, right) => left.localeCompare(right));
}

export function prepareConfiguredRuntimeModels(params: {
  config: OpenClawConfig;
  inlineProviderModels: readonly InlineModelEntry[];
  configuredModelRefs: readonly ModelCatalogRef[];
  metadataSnapshot: PluginMetadataSnapshot;
  preparedStaticProviderCatalog?: PreparedProviderStaticCatalog;
  providerStaticModels: readonly ProviderRuntimeModel[];
  resolveStaticCatalogModel: (lookup: {
    provider: string;
    modelId: string;
  }) => ProviderRuntimeModel | undefined;
  matchesStaticModelId: StaticModelIdMatcher;
}): PreparedConfiguredRuntimeModel[] {
  const prepared: PreparedConfiguredRuntimeModel[] = [];
  for (const { modelId, provider } of dedupeByKey(params.configuredModelRefs, (ref) =>
    buildModelCatalogMergeKey(ref.provider, ref.modelId),
  )) {
    const matches = (candidate: Pick<InlineModelEntry, "id" | "provider">) =>
      params.matchesStaticModelId({
        candidateId: candidate.id,
        rowProvider: candidate.provider,
        provider,
        modelId,
      });
    // Match request-time fallback precedence exactly: manifest/runtime-discovery rows win,
    // and the provider-static catalog fills only models absent from that surface.
    let model =
      params.resolveStaticCatalogModel({ provider, modelId }) ??
      findPreparedProviderStaticCatalogModel({
        prepared: params.preparedStaticProviderCatalog,
        metadataSnapshot: params.metadataSnapshot,
        provider,
        modelId,
        matchesStaticModelId: params.matchesStaticModelId,
      }) ??
      params.providerStaticModels.find(matches);
    if (!model) {
      const inlineModel = params.inlineProviderModels.find(matches);
      const providerConfig =
        inlineModel &&
        findNormalizedProviderValue(params.config.models?.providers, inlineModel.provider);
      // Excluding an implicit catalog must not discard an authored transport definition.
      // Missing authored API metadata remains unresolved, matching request-time inline lookup.
      if (inlineModel?.api && providerConfig) {
        model = completeInlineProviderModel(inlineModel, providerConfig);
      }
    }
    if (model) {
      prepared.push({ provider, modelId, model });
    }
  }
  return prepared;
}

/** Resolve concrete runtime capabilities once while materializing agent facts. */
export function prepareRuntimeCapabilityModels(params: {
  config: OpenClawConfig;
  agentId?: string;
  candidates: readonly ModelCatalogEntry[];
  resolveRuntimeModel: (lookup: {
    provider: string;
    modelId: string;
  }) => ProviderRuntimeModel | undefined;
}): PreparedRuntimeCapabilityModel[] {
  const prepared: PreparedRuntimeCapabilityModel[] = [];
  const seen = new Set<string>();
  for (const candidate of params.candidates) {
    const provider = normalizeProviderId(candidate.provider);
    const modelId = candidate.id.trim();
    if (!provider || !modelId) {
      continue;
    }
    const runtime = resolveEffectiveAgentRuntime({
      cfg: params.config,
      provider,
      modelId,
      modelApi: candidate.api,
      modelBaseUrl: candidate.baseUrl,
      agentId: params.agentId,
    });
    if (runtime === provider || runtime === "openclaw") {
      continue;
    }
    const key = buildModelCatalogMergeKey(provider, modelId);
    if (seen.has(key)) {
      continue;
    }
    const model = params.resolveRuntimeModel({ provider: runtime, modelId });
    if (!model) {
      continue;
    }
    seen.add(key);
    prepared.push({ provider, modelId, model });
  }
  return prepared;
}

function findPreparedProviderStaticCatalogModel(params: {
  prepared: PreparedProviderStaticCatalog | undefined;
  metadataSnapshot: PluginMetadataSnapshot;
  provider: string;
  modelId: string;
  matchesStaticModelId: StaticModelIdMatcher;
}): ProviderRuntimeModel | undefined {
  if (!params.prepared) {
    return undefined;
  }
  for (const { providerConfigs } of params.prepared.entries) {
    for (const [providerId, providerConfig] of Object.entries(providerConfigs)) {
      const model = (providerConfig.models ?? []).find((candidate) =>
        params.matchesStaticModelId({
          candidateId: candidate.id,
          rowProvider: providerId,
          provider: params.provider,
          modelId: params.modelId,
        }),
      );
      if (!model) {
        continue;
      }
      const [resolved] = buildInlineProviderModels(
        { [providerId]: { ...providerConfig, models: [model] } },
        { providerMetadataOwners: params.metadataSnapshot.owners },
      );
      if (resolved) {
        return resolved as ProviderRuntimeModel;
      }
    }
  }
  return undefined;
}

export function listConfiguredOwnerInputs(
  config: OpenClawConfig,
  defaultWorkspaceDir?: string,
  allowGatewaySubagentBinding?: boolean,
  preservedWorkspaceByAgentDir?: ReadonlyMap<string, ReadonlyMap<string, string>>,
  /** The published inventory; refreshes inside a lifecycle lease cannot read it from cache. */
  pluginMetadataSnapshot?: PluginMetadataSnapshot,
): PreparedModelRuntimeInput[] {
  const compatibilityAgentId = tryResolveLegacyCompatibilityAgentId(config);
  const inheritedAuthDir = resolveLegacyInheritedAuthDir(config);
  const statePath = resolveOpenClawStateSqlitePath();
  return listAgentIds(config)
    .filter((agentId) => {
      const deletion = getOrLoadAgentDeletionJournalStatus(statePath, agentId, () => undefined);
      return (
        deletion !== "pending" &&
        deletion !== "complete" &&
        !readAgentDatabaseReadAdmissionRefusal(agentId)
      );
    })
    .map((agentId) => {
      const agentDir = resolveAgentDir(config, agentId);
      const launchWorkspaceDir =
        preservedWorkspaceByAgentDir?.get(agentId)?.get(agentDir) ??
        (agentId === compatibilityAgentId ? defaultWorkspaceDir : undefined);
      const preserveWorkspaceDirOnRefresh =
        launchWorkspaceDir &&
        !resolveAgentEntry(config, agentId)?.workspace?.trim() &&
        !config.agents?.defaults?.workspace?.trim();
      const workspaceDir = preserveWorkspaceDirOnRefresh
        ? launchWorkspaceDir
        : resolveAgentWorkspaceDir(config, agentId);
      const configured = resolveDefaultModelForAgent({
        cfg: config,
        agentId,
        manifestPlugins: pluginMetadataSnapshot,
      });
      const subagentModel = resolveSubagentConfiguredModelSelection({
        cfg: config,
        agentId,
        includeAgentPrimary: false,
      });
      const input: PreparedModelRuntimeInput = {
        agentId,
        agentDir,
        config,
        inheritedAuthDir,
        workspaceDir,
        runtimePluginSelections: resolveModelCandidateChain({
          cfg: config,
          agentId,
          manifestPlugins: [],
          provider: configured?.provider,
          model: configured?.model,
          requestedRouteResolution: "resolved",
          // Session policy can narrow either configured chain after admission waits. Prepare
          // their owners once so nested execution never expands an already frozen generation.
          fallbacksOverride: [
            ...resolveConfiguredModelFallbacks({ cfg: config, agentId }),
            ...(subagentModel ? [subagentModel] : []),
            ...(resolveSubagentSpawnModelFallbacksOverride(config, agentId) ?? []),
          ],
        }).map((candidate) => ({
          provider: candidate.provider,
          modelId: candidate.model,
          agentId,
        })),
      };
      if (allowGatewaySubagentBinding === true) {
        input.allowGatewaySubagentBinding = true;
      }
      if (preserveWorkspaceDirOnRefresh) {
        input.preserveWorkspaceDirOnRefresh = true;
      }
      return input;
    });
}
