import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import {
  findNormalizedProviderKey,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { toAgentEntriesRecord } from "../agents/agent-scope-config.js";
import { getScopedAuthProfileEnv } from "../agents/auth-profiles/runtime-scope.js";
import { isSharedAuthProfileWrite } from "../agents/auth-profiles/shared-store-bootstrap.js";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import { isNonSecretApiKeyMarker } from "../agents/model-auth-markers.js";
import { resolveModelRuntimePolicy } from "../agents/model-runtime-policy.js";
import { applyMergePatch } from "../config/merge-patch.js";
import { mergeAgentModelEntryForConfig } from "../config/model-input.js";
import { materializeModelPolicyAllowlist } from "../config/model-policy-allowlist-migration.js";
import { resolveMergedModelProviderEntry } from "../config/model-provider-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseSecretRef } from "../config/types.secrets.js";
import { materializeUtilityModelSeparation } from "../config/utility-model-separation-migration.js";
import { normalizeAgentId, normalizeAgentIdStrict } from "../routing/session-key.js";

type SystemAgentModelSelectionParams = {
  config: OpenClawConfig;
  previousConfig?: OpenClawConfig | null;
  model: string;
  modelTarget?: "utility";
  targetAgentId?: string;
  agentRuntimeId?: string;
  runtimeInDefaults?: boolean;
  authProfileId?: string;
};

export async function createSystemAgentModelSelectionUpdater(
  params: Omit<SystemAgentModelSelectionParams, "config" | "previousConfig">,
): Promise<(config: OpenClawConfig, previousConfig?: OpenClawConfig | null) => OpenClawConfig> {
  const [agentScope, modelConfig, runtimePolicy] = await Promise.all([
    import("../agents/agent-scope.js"),
    import("../commands/models/shared.js"),
    import("../agents/model-runtime-policy.js"),
  ]);
  return (config, previousConfig = config) => {
    const selection = { ...params };
    let nextConfig = structuredClone(
      selection.modelTarget === "utility"
        ? materializeUtilityModelSeparation(config, previousConfig).config
        : config,
    );
    const normalizedTarget =
      selection.targetAgentId === undefined
        ? null
        : normalizeAgentIdStrict(selection.targetAgentId);
    if (normalizedTarget && !normalizedTarget.ok) {
      throw new Error(`Could not resolve configured agent "${selection.targetAgentId}".`);
    }
    const targetAgentId = normalizedTarget?.value;
    const agentId = agentScope.resolveAmbientOwnerAgentId(nextConfig, targetAgentId);
    const roster = agentScope.listAgentEntries(nextConfig);
    if (targetAgentId && !roster.some((entry) => normalizeAgentId(entry.id) === targetAgentId)) {
      throw new Error(`Could not resolve configured agent "${targetAgentId}".`);
    }
    const writesAgent = Boolean(
      targetAgentId ||
      (selection.modelTarget === "utility"
        ? nextConfig.agents?.ownership === "explicit" ||
          agentScope.resolveAgentConfig(nextConfig, agentId)?.utilityModel !== undefined
        : agentScope.resolveAgentExplicitModelPrimary(nextConfig, agentId)),
    );
    const target = modelConfig.resolveModelTarget({ raw: selection.model, cfg: nextConfig });
    const key = modelConfig.upsertCanonicalModelConfigEntry({}, target);

    const configuredVisibleModels = nextConfig.agents?.defaults?.models;
    if (configuredVisibleModels && Object.keys(configuredVisibleModels).length > 0) {
      modelConfig.upsertCanonicalModelConfigEntry(configuredVisibleModels, target);
    }
    if (selection.runtimeInDefaults) {
      const policySource = structuredClone(previousConfig);
      const previousModels = policySource?.agents?.defaults?.models;
      if (previousModels && Object.keys(previousModels).length > 0) {
        modelConfig.upsertCanonicalModelConfigEntry(previousModels, target);
      }
      nextConfig = materializeModelPolicyAllowlist(nextConfig, policySource).config;
    }
    nextConfig.agents ??= {};
    nextConfig.agents.defaults ??= {};
    const agentDefaults = nextConfig.agents.defaults;

    const agentEntries = toAgentEntriesRecord(roster);
    if (writesAgent || (selection.agentRuntimeId && !selection.runtimeInDefaults)) {
      nextConfig.agents = { ...nextConfig.agents, entries: agentEntries };
    }
    const agentEntryKey =
      roster.find((entry) => normalizeAgentId(entry.id) === agentId)?.id ?? agentId;
    const agent = agentEntries[agentEntryKey];
    if (writesAgent) {
      if (!agent) {
        throw new Error(`Could not resolve configured default agent "${agentId}".`);
      }
      const agentModels = { ...agent.models };
      agent.models = agentModels;
      modelConfig.upsertCanonicalModelConfigEntry(agentModels, target);
    }

    if (selection.agentRuntimeId) {
      const runtimeTarget = selection.runtimeInDefaults
        ? agentDefaults
        : (agentEntries[agentEntryKey] ??= {});
      const agentModels = { ...runtimeTarget.models };
      const agentKey = modelConfig.upsertCanonicalModelConfigEntry(agentModels, target);
      agentModels[agentKey] = {
        ...agentModels[agentKey],
        agentRuntime: { id: selection.agentRuntimeId },
      };
      runtimeTarget.models = agentModels;
    } else if (selection.modelTarget !== "utility") {
      for (const owner of [agentDefaults, agent]) {
        if (owner?.models && Object.keys(owner.models).length > 0) {
          const models = { ...owner.models };
          const modelKey = modelConfig.upsertCanonicalModelConfigEntry(models, target);
          const entry = { ...models[modelKey] };
          delete entry.agentRuntime;
          models[modelKey] = entry;
          owner.models = models;
        }
      }
    }
    const selectedModel = selection.authProfileId ? `${key}@${selection.authProfileId}` : key;
    if (selection.modelTarget === "utility") {
      const owner = writesAgent && agent ? agent : agentDefaults;
      const existing = owner.utilityModel;
      owner.utilityModel =
        typeof existing === "object" ? { ...existing, primary: selectedModel } : selectedModel;
    } else {
      agentScope.setAgentEffectiveModelPrimary(nextConfig, agentId, selectedModel, {
        forceAgent: Boolean(targetAgentId),
      });
    }
    if (selection.agentRuntimeId) {
      const effectiveRuntime = runtimePolicy.resolveModelRuntimePolicy({
        config: nextConfig,
        provider: target.provider,
        modelId: target.model,
        agentId,
      }).policy?.id;
      if (effectiveRuntime !== selection.agentRuntimeId) {
        throw new Error(`Could not pin ${key} to the ${selection.agentRuntimeId} runtime.`);
      }
    }
    return nextConfig;
  };
}

export async function applySystemAgentModelSelection(
  params: SystemAgentModelSelectionParams,
): Promise<OpenClawConfig> {
  const update = await createSystemAgentModelSelectionUpdater(params);
  return update(params.config, params.previousConfig);
}

export function withCodexHomeScope(
  config: OpenClawConfig,
  homeScope: "agent" | "user",
): OpenClawConfig {
  const entry = config.plugins?.entries?.codex;
  const pluginConfig = entry?.config ?? {};
  return {
    ...config,
    plugins: {
      ...config.plugins,
      entries: {
        ...config.plugins?.entries,
        codex: {
          ...entry,
          config: {
            ...pluginConfig,
            appServer: {
              ...(isRecord(pluginConfig.appServer) ? pluginConfig.appServer : {}),
              homeScope,
            },
          },
        },
      },
    },
  };
}

export function prepareSetupModelRuntime(params: {
  config: OpenClawConfig;
  modelRef: string;
  agentId: string;
  agentRuntimeId?: string;
}): { config: OpenClawConfig; agentRuntimeId?: string } {
  const agentRuntimeId =
    params.agentRuntimeId ??
    resolveModelRuntimePolicy({
      config: params.config,
      modelId: params.modelRef,
      agentId: params.agentId,
    }).policy?.id;
  if (!params.agentRuntimeId) {
    return { config: params.config, agentRuntimeId };
  }
  const agents = params.config.agents;
  const agent = agents?.entries?.[params.agentId];
  return {
    agentRuntimeId,
    config: {
      ...params.config,
      agents: {
        ...agents,
        entries: {
          ...agents?.entries,
          [params.agentId]: {
            ...agent,
            models: {
              ...agent?.models,
              [params.modelRef]: {
                ...agent?.models?.[params.modelRef],
                agentRuntime: { id: params.agentRuntimeId },
              },
            },
          },
        },
      },
    },
  };
}

export function mergeSavedSetupInferenceConfig(base: OpenClawConfig, saved: unknown): unknown {
  const savedProviders =
    isRecord(saved) && isRecord(saved.models) ? saved.models.providers : undefined;
  if (!isRecord(savedProviders)) {
    return applyMergePatch(base, saved);
  }
  const providers = { ...base.models?.providers };
  for (const [provider, config] of Object.entries(savedProviders)) {
    const currentKey = findNormalizedProviderKey(providers, provider);
    if (currentKey) {
      delete providers[currentKey];
    }
    if (!isRecord(config) || !Array.isArray(config.models)) {
      continue;
    }
    for (const model of config.models) {
      if (!isRecord(model)) {
        continue;
      }
      if (Array.isArray(model.input) && model.input.includes("document")) {
        model.input = model.input.filter((item) => item !== "document");
      }
      if (isRecord(model.compat)) {
        delete model.compat.supportsTopP;
        delete model.compat.supportedServiceTiers;
      }
    }
  }
  return applyMergePatch({ ...base, models: { ...base.models, providers } }, saved);
}

export function projectSetupInferenceConfig(params: {
  base: OpenClawConfig;
  prepared: OpenClawConfig;
  modelRef: string;
  sourceModelRef?: string;
  accountOnly?: boolean;
  agentId: string;
  agentDir?: string;
  profileId?: string;
  credential?: AuthProfileCredential;
  pluginId?: string;
  agentRuntimeId?: string;
}): OpenClawConfig {
  const config = structuredClone(params.base);
  if (params.profileId) {
    const profile = params.prepared.auth?.profiles?.[params.profileId];
    if (profile) {
      config.auth = {
        ...config.auth,
        profiles: { ...config.auth?.profiles, [params.profileId]: structuredClone(profile) },
      };
    }
  }
  const provider = parseProviderModelRef(params.modelRef)?.provider ?? "";
  const providerEntry = resolveMergedModelProviderEntry(params.prepared, provider);
  if (providerEntry) {
    const { providerKey, providerConfig } = providerEntry;
    const selectedProvider = structuredClone(providerConfig);
    if (params.accountOnly) {
      const existing = resolveMergedModelProviderEntry(params.base, provider)?.providerConfig;
      if (existing?.apiKey !== undefined) {
        selectedProvider.apiKey = existing.apiKey;
      } else {
        delete selectedProvider.apiKey;
      }
      const header = existing?.headers?.["api-key"];
      if (header !== undefined) {
        (selectedProvider.headers ??= {})["api-key"] = header;
      } else if (selectedProvider.headers) {
        delete selectedProvider.headers["api-key"];
      }
    } else if (params.profileId) {
      if (params.credential?.type === "api_key" || params.credential?.type === "token") {
        if (!parseSecretRef(selectedProvider.apiKey, params.prepared.secrets?.defaults)) {
          const key =
            params.credential.type === "api_key" ? params.credential.key : params.credential.token;
          if (key && isNonSecretApiKeyMarker(key, { includeEnvVarName: false })) {
            selectedProvider.apiKey = key.trim();
          } else if (
            params.credential.type === "api_key" &&
            params.credential.setup &&
            !resolveMergedModelProviderEntry(params.base, provider)?.providerConfig.apiKey &&
            !isSharedAuthProfileWrite({
              agentDir: params.agentDir,
              allowExplicitMain: true,
              env: getScopedAuthProfileEnv() ?? process.env,
            })
          ) {
            delete selectedProvider.apiKey;
          } else {
            selectedProvider.apiKey = params.profileId;
          }
        }
      } else {
        delete selectedProvider.apiKey;
      }
    }
    if (
      !params.accountOnly &&
      selectedProvider.headers?.["api-key"] &&
      params.credential?.type === "api_key" &&
      params.credential.keyRef
    ) {
      selectedProvider.headers["api-key"] = params.credential.keyRef;
    }
    config.models = {
      ...config.models,
      providers: {
        ...Object.fromEntries(
          Object.entries(config.models?.providers ?? {}).filter(
            ([key]) => normalizeProviderId(key) !== normalizeProviderId(providerKey),
          ),
        ),
        [providerKey]: selectedProvider,
      },
    };
  }
  for (const pluginId of new Set([params.pluginId, params.agentRuntimeId])) {
    const plugin = pluginId ? params.prepared.plugins?.entries?.[pluginId] : undefined;
    if (pluginId && plugin) {
      config.plugins = {
        ...config.plugins,
        entries: { ...config.plugins?.entries, [pluginId]: structuredClone(plugin) },
      };
    }
  }
  if (params.prepared.memory?.search) {
    config.memory = {
      ...config.memory,
      search: structuredClone(params.prepared.memory.search),
    };
  }
  for (const [id, agent] of Object.entries(config.agents?.entries ?? {})) {
    const search = params.prepared.agents?.entries?.[id]?.memory?.search;
    if (search) {
      agent.memory = { ...agent.memory, search: structuredClone(search) };
    }
  }
  const modelKey = params.sourceModelRef ?? params.modelRef;
  const defaultModel = params.prepared.agents?.defaults?.models?.[modelKey];
  if (defaultModel) {
    const defaults = ((config.agents ??= {}).defaults ??= {});
    const models = (defaults.models ??= {});
    models[params.modelRef] = mergeAgentModelEntryForConfig(
      models[params.modelRef],
      structuredClone(defaultModel),
    );
  }
  const agentModel = params.prepared.agents?.entries?.[params.agentId]?.models?.[modelKey];
  if (agentModel) {
    const entries = ((config.agents ??= {}).entries ??= {});
    const models = ((entries[params.agentId] ??= {}).models ??= {});
    models[params.modelRef] = mergeAgentModelEntryForConfig(
      models[params.modelRef],
      structuredClone(agentModel),
    );
  }
  return config;
}
