import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import {
  resolveAgentModelFallbackValues,
  resolveAgentModelPrimaryValue,
  resolveSelectedModelFallbacksOverride,
} from "../config/model-input.js";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderConfig,
} from "../config/model-provider-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasConfiguredSecretInput } from "../config/types.secrets.js";
import {
  resolveConfiguredMediaEntryCapabilities,
  resolveEffectiveMediaEntryCapabilities,
} from "../media-understanding/entry-capabilities.js";
import { buildMediaUnderstandingCapabilityRegistry } from "../media-understanding/provider-capability-registry.js";
import { loadManifestMetadataSnapshot } from "../plugins/manifest-contract-eligibility.js";
import {
  resolveProviderModelPolicySurface,
  resolveProviderModelRoutes,
} from "../plugins/provider-model-routes.js";
import { modelKey } from "../shared/model-key.js";
import { resolveRegisteredAgentIdForDir } from "./agent-dir-registry.js";
import { resolveAgentEntry, resolveAgentModelConfigForRuntime } from "./agent-scope-config.js";
import { resolveExplicitAuthOrderSelection } from "./auth-profiles/explicit-order.js";
import { resolveAuthProfileOrderWithMetadata } from "./auth-profiles/order.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { DEFAULT_PROVIDER } from "./defaults.js";
import { resolveProviderEntryApiKeyProfileReference } from "./model-auth-provider-config.js";
import { resolveEligibleManifestCatalogPlugins } from "./model-catalog-manifest.js";
import { normalizeCatalogRouteBaseUrl } from "./model-compat-catalog.js";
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
  probeCandidates?: ReadonlyMap<string, string>;
  modelOnlyProfiles?: Map<string, AuthProfileStore["profiles"]>;
}): AuthProfileStore {
  const { config = {}, store } = params;
  const bindings = config.tools?.media?.models ?? [];
  if (!bindings.some((entry) => entry.profile || entry.preferredProfile)) {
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
  const primary =
    resolveAgentModelPrimaryValue(model) ?? resolveAgentModelPrimaryValue(defaults?.model);
  const fallbacks =
    resolveSelectedModelFallbacksOverride(model) ??
    resolveAgentModelFallbackValues(defaults?.model);
  const utility = readUtilityModelSetting(config, agentId);
  const automaticModels = new Set([
    primary,
    ...fallbacks,
    ...(utility.kind === "explicit" ? [utility.modelRef] : []),
    ...(utility.kind !== "disabled" ? utility.fallbacks : []),
  ]);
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
        model: { primary, fallbacks },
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
  let providerRegistry: ReturnType<typeof buildMediaUnderstandingCapabilityRegistry> | undefined;
  const profiles = Object.fromEntries(
    Object.entries(store.profiles).filter(([id, credential]) => {
      if (
        credential.type === "oauth" ||
        sharedProfileIds.has(id) ||
        params.selectedProfileIds?.includes(id)
      ) {
        return true;
      }
      const provider = providerForAuth(credential.provider);
      const uses = bindings.filter(
        (entry) =>
          (entry.type ?? (entry.command ? "cli" : "provider")) === "provider" &&
          (entry.profile?.trim() || entry.preferredProfile?.trim()) === id &&
          entry.provider &&
          providerForAuth(entry.provider) === provider,
      );
      if (
        !uses.length ||
        uses.some((entry) => {
          const capabilities =
            resolveConfiguredMediaEntryCapabilities(entry) ??
            resolveEffectiveMediaEntryCapabilities({
              entry,
              providerRegistry: (providerRegistry ??=
                buildMediaUnderstandingCapabilityRegistry(config)),
            });
          return capabilities?.length !== 1 || capabilities[0] !== "audio";
        })
      ) {
        return true;
      }
      if (credential.type === "token") {
        const policy = resolveProviderModelPolicySurface(provider)?.resolveModelAuthPolicy?.({
          provider,
          mode: credential.type,
        });
        if (policy?.authRequirement === "subscription") {
          return true;
        }
      }
      if (
        Object.keys(config.models?.providers ?? {}).some((providerId) => {
          const binding = resolveProviderEntryApiKeyProfileReference({
            cfg: config,
            provider: providerId,
            store,
          });
          return (
            (binding.kind === "profile" || binding.kind === "profile-incompatible") &&
            binding.profileId === id
          );
        })
      ) {
        return true;
      }
      return refs.some(({ value, capability }) => {
        if (capability) {
          return false;
        }
        const ref = splitTrailingAuthProfile(value);
        if (ref.profile ? ref.profile !== id : !automaticModels.has(value)) {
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
        if (!resolved || providerForAuth(resolved.ref.provider) !== provider) {
          return false;
        }
        if (ref.profile) {
          return true;
        }
        const chat = resolved.ref;
        const probeModel = params.probeCandidates?.get(chat.provider);
        if (probeModel && probeModel !== chat.model) {
          return false;
        }
        const connection = resolveMergedModelProviderConfig(config, chat.provider);
        if (hasConfiguredSecretInput(connection?.apiKey, config.secrets?.defaults)) {
          return false;
        }
        let baseUrl = connection?.baseUrl;
        if (!baseUrl) {
          const routes = resolveProviderModelRoutes({
            provider: chat.provider,
            modelId: chat.model,
            env: params.env,
          });
          if (routes?.kind === "routes") {
            baseUrl = routes.routes.find((route) => route.authRequirement === "api-key")?.baseUrl;
          } else if (
            !routes &&
            uses.some((entry) => entry.baseUrl || config.tools?.media?.audio?.baseUrl)
          ) {
            const snapshot = loadManifestMetadataSnapshot({ config, env: params.env });
            for (const plugin of resolveEligibleManifestCatalogPlugins(snapshot, config)) {
              baseUrl = plugin.modelCatalog?.providers?.[chat.provider]?.baseUrl;
              if (baseUrl) {
                break;
              }
            }
          }
        }
        const configuredModel = findConfiguredProviderModel(connection, chat.provider, chat.model);
        const endpoint = (url?: string) => normalizeCatalogRouteBaseUrl((url ?? baseUrl)?.trim());
        const modelEndpoint = endpoint(configuredModel?.baseUrl);
        if (
          !uses.every(
            (entry) =>
              endpoint(entry.baseUrl ?? config.tools?.media?.audio?.baseUrl) === modelEndpoint,
          )
        ) {
          return false;
        }
        const order = resolveAuthProfileOrderWithMetadata({
          cfg: config,
          store,
          provider: chat.provider,
          forModel: chat.model,
          readinessMode: "read-only",
        });
        if (order.hasExplicitOrder || order.profileIds.length !== 1 || order.profileIds[0] !== id) {
          return false;
        }
        if (!probeModel && modelEndpoint !== endpoint(baseUrl)) {
          params.modelOnlyProfiles?.set(modelKey(chat.provider, chat.model), { [id]: credential });
          return false;
        }
        return true;
      });
    }),
  );
  return Object.keys(profiles).length === Object.keys(store.profiles).length
    ? store
    : { ...store, profiles };
}
