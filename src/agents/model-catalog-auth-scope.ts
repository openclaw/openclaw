import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import { findNormalizedProviderKey } from "@openclaw/model-catalog-core/provider-id";
import {
  resolveAgentModelFallbackValues,
  resolveAgentModelPrimaryValue,
  resolveSelectedModelFallbacksOverride,
} from "../config/model-input.js";
import { copyConfigResolutionFacts } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveRegisteredAgentIdForDir } from "./agent-dir-registry.js";
import { resolveAgentEntry, resolveAgentModelConfigForRuntime } from "./agent-scope-config.js";
import { resolveExplicitAuthOrderSelection } from "./auth-profiles/explicit-order.js";
import { resolveAuthProfileOrder } from "./auth-profiles/order.js";
import { bindCatalogAuthProfileScope } from "./auth-profiles/runtime-scope.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { DEFAULT_PROVIDER } from "./defaults.js";
import { resolveProviderEntryApiKeyProfileReference } from "./model-auth-provider-config.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { resolveModelRefWithConfiguredAliases } from "./model-selection-shared.js";
import { resolveProviderIdForAuth } from "./provider-auth-aliases.js";
import { readUtilityModelSetting } from "./utility-model-setting.js";

export function scopeModelCatalogAuth(params: {
  config?: OpenClawConfig;
  store: AuthProfileStore;
  agentId?: string;
  agentDir?: string;
  env?: NodeJS.ProcessEnv;
  selectedProfileIds?: readonly string[];
}): AuthProfileStore {
  const { config = {}, store } = params;
  const bindings = config.tools?.media?.models ?? [];
  if (!bindings.length) {
    return store;
  }
  const providerForAuth = (provider: string) =>
    resolveProviderIdForAuth(provider, { config, env: params.env });
  const agentId =
    params.agentId ??
    (params.agentDir ? resolveRegisteredAgentIdForDir(params.agentDir, params.env) : undefined);
  const agent = agentId ? resolveAgentEntry(config, agentId) : undefined;
  const defaults = config.agents?.defaults;
  const model = resolveAgentModelConfigForRuntime(agent);
  const utility = readUtilityModelSetting(config, agentId);
  const refs = collectConfiguredModelRefs({
    tools: { exec: { reviewer: agent?.tools?.exec?.reviewer ?? config.tools?.exec?.reviewer } },
    agents: {
      defaults: {
        ...defaults,
        ...agent,
        utilityModel:
          utility.kind === "disabled"
            ? ""
            : {
                primary: utility.kind === "explicit" ? utility.modelRef : undefined,
                fallbacks: utility.fallbacks,
              },
        heartbeat: { ...defaults?.heartbeat, ...agent?.heartbeat },
        subagents: { ...defaults?.subagents, ...agent?.subagents },
        model: {
          primary:
            resolveAgentModelPrimaryValue(model) ?? resolveAgentModelPrimaryValue(defaults?.model),
          fallbacks:
            resolveSelectedModelFallbacksOverride(model) ??
            resolveAgentModelFallbackValues(defaults?.model),
        },
      },
    },
  });
  const sharedProfileIds = new Set<string>();
  for (const providerKey of new Set([
    ...Object.keys(store.order ?? {}),
    ...Object.keys(config.auth?.order ?? {}),
  ])) {
    const providerAuthKey = providerForAuth(providerKey);
    const { order } = resolveExplicitAuthOrderSelection({
      storeOrder: store.order,
      configuredOrder: config.auth?.order,
      providerKey,
      providerAuthKey,
    });
    for (const id of order ?? []) {
      const credential = store.profiles[id];
      if (credential && providerForAuth(credential.provider) === providerAuthKey) {
        sharedProfileIds.add(id);
      }
    }
  }
  const profiles = Object.fromEntries(
    Object.entries(store.profiles).filter(([id, credential]) => {
      const provider = providerForAuth(credential.provider);
      const uses = bindings.filter(
        (entry) =>
          entry?.type !== "cli" &&
          (entry?.profile?.trim() || entry?.preferredProfile?.trim()) === id &&
          entry?.provider &&
          providerForAuth(entry.provider) === provider,
      );
      if (
        !uses.length ||
        uses.some((entry) => entry?.capabilities?.length !== 1 || entry.capabilities[0] !== "audio")
      ) {
        return true;
      }
      if (sharedProfileIds.has(id) || params.selectedProfileIds?.includes(id)) {
        return true;
      }
      if (
        Object.keys(config.models?.providers ?? {}).some((providerId) => {
          const binding = resolveProviderEntryApiKeyProfileReference({
            cfg: config,
            provider: providerId,
            store,
          });
          return binding.kind === "profile" && binding.profileId === id;
        })
      ) {
        return true;
      }
      return refs.some(({ value, capability }) => {
        if (capability) {
          return false;
        }
        const ref = splitTrailingAuthProfile(value);
        if (ref.profile !== id) {
          return false;
        }
        const resolved = resolveModelRefWithConfiguredAliases({
          cfg: config,
          agentId,
          defaultProvider: DEFAULT_PROVIDER,
          raw: ref.model,
          allowManifestNormalization: false,
          allowPluginNormalization: false,
        });
        return resolved !== null && providerForAuth(resolved.ref.provider) === provider;
      });
    }),
  );
  return Object.keys(profiles).length === Object.keys(store.profiles).length
    ? store
    : { ...store, profiles };
}

export function scopeModelCatalogConfig(
  params: Parameters<typeof scopeModelCatalogAuth>[0] & { config: OpenClawConfig },
): OpenClawConfig {
  if (
    !params.config.tools?.media?.models?.some((entry) => entry?.profile || entry?.preferredProfile)
  ) {
    return params.config;
  }
  const { store, ...scope } = params;
  scope.agentId ??= scope.agentDir
    ? resolveRegisteredAgentIdForDir(scope.agentDir, scope.env)
    : undefined;
  const scoped = scopeModelCatalogAuth({ ...scope, store });
  const providers = new Set(
    Object.entries(store.profiles)
      .filter(([id]) => !scoped.profiles[id])
      .map(([, profile]) =>
        resolveProviderIdForAuth(profile.provider, { config: params.config, env: params.env }),
      ),
  );
  const order = { ...params.config.auth?.order };
  for (const provider of providers) {
    order[findNormalizedProviderKey(order, provider) ?? provider] = resolveAuthProfileOrder({
      cfg: params.config,
      store: scoped,
      provider,
      readinessMode: "read-only",
      cooldownScope: "all-models",
      includePendingOAuthRefresh: true,
    });
  }
  const config = {
    ...params.config,
    ...(providers.size ? { auth: { ...params.config.auth, order } } : {}),
  };
  copyConfigResolutionFacts(params.config, config);
  bindCatalogAuthProfileScope(config, (currentStore) =>
    scopeModelCatalogAuth({ ...scope, store: currentStore }),
  );
  return config;
}
