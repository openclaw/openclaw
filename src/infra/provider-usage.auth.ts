import { collectConfiguredModelRefValues } from "@openclaw/model-catalog-core/configured-model-refs";
import { parseModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import {
  dedupeProfileIds,
  ensureAuthProfileStore,
  ensureAuthProfileStoreAsync,
  ensureAuthProfileStoreWithoutExternalProfilesAsync,
  hasAnyAuthProfileStoreSourceAsync,
  resolveApiKeyForProfile,
  resolveAuthProfileOrder,
  type AuthProfileStore,
} from "../agents/auth-profiles.js";
import {
  isStoredCredentialCompatibleWithAuthProvider,
  resolveAuthProfileEligibility,
} from "../agents/auth-profiles/order.js";
import {
  readAuthProfileUsageStats,
  resolveProfileUnusableUntil,
} from "../agents/auth-profiles/usage-state.js";
import { fingerprintAuthProfileCredential } from "../agents/execution-auth-binding.js";
import { collectConfiguredAgentHarnessRuntimes } from "../agents/harness-runtimes.js";
import { resolveEnvApiKey } from "../agents/model-auth-env.js";
import { isNonSecretApiKeyMarker } from "../agents/model-auth-markers.js";
import { resolveProviderEntryApiKeyProfileReference } from "../agents/model-auth-provider-config.js";
import { resolveUsableCustomProviderApiKey } from "../agents/model-auth.js";
import { normalizeProviderId } from "../agents/model-selection.js";
import { getRuntimeConfig, type OpenClawConfig } from "../config/config.js";
import { normalizePluginsConfig } from "../plugins/config-state.js";
import { loadManifestMetadataSnapshot } from "../plugins/manifest-contract-eligibility.js";
import {
  isActivatedManifestOwner,
  passesManifestOwnerBasePolicy,
} from "../plugins/manifest-owner-policy.js";
import type { PluginManifestRecord } from "../plugins/manifest-registry.js";
import { resolveProviderUsageAuthWithPlugin } from "../plugins/provider-runtime.js";
import type { ProviderUsageAuthToken } from "../plugins/provider-runtime.types.js";
import { warnPluginSdkDeprecation } from "../plugins/sdk-deprecation.js";
import { resolveProviderAuthEnvVarCandidatesCore } from "../secrets/provider-env-vars.js";
import { normalizeSecretInput } from "../utils/normalize-secret-input.js";
import { isOAuthOnlyUsageProvider } from "./provider-usage.shared.js";
import type { UsageProviderId } from "./provider-usage.types.js";

export type ProviderAuth = ProviderUsageAuthToken & {
  provider: UsageProviderId;
  hookProvider?: string;
};

type AuthStore = AuthProfileStore;

function projectUsageAuthToken(auth: ProviderUsageAuthToken): ProviderUsageAuthToken {
  return {
    token: auth.token,
    ...(auth.authProfileId ? { authProfileId: auth.authProfileId } : {}),
    ...(auth.authFlow ? { authFlow: auth.authFlow } : {}),
    ...(auth.accountId ? { accountId: auth.accountId } : {}),
    ...(auth.subscriptionType ? { subscriptionType: auth.subscriptionType } : {}),
    ...(auth.rateLimitTier ? { rateLimitTier: auth.rateLimitTier } : {}),
    ...(auth.email ? { email: auth.email } : {}),
  };
}

type UsageAuthState = {
  signal?: AbortSignal;
  requiredAuthProfileId?: string;
  onResolvedOAuthFingerprint?: (fingerprint: string) => void;
  profileByKey?: Map<string, string>;
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  agentDir?: string;
  allowAuthProfileStore: boolean;
  getStore?: () => AuthStore | Promise<AuthStore>;
  store?: AuthStore;
};

async function resolveUsageAuthStore(state: UsageAuthState): Promise<AuthStore> {
  state.store ??= await (state.getStore?.() ??
    ensureAuthProfileStoreAsync(state.agentDir, {
      allowKeychainPrompt: false,
    }));
  return state.store;
}

type ProviderApiKeyCandidatesParams = {
  state: UsageAuthState;
  providerIds: string[];
  envDirect?: Array<string | undefined>;
};

function resolveUsageProfileIds(
  state: UsageAuthState,
  store: AuthStore,
  provider: string,
): string[] {
  const profileId = state.requiredAuthProfileId;
  if (!profileId) {
    return resolveAuthProfileOrder({ cfg: state.cfg, store, provider });
  }
  const credential = store.profiles[profileId];
  return credential &&
    isStoredCredentialCompatibleWithAuthProvider({ cfg: state.cfg, provider, credential })
    ? [profileId]
    : [];
}

type UsageKeyCandidate = string | { profileId: string; store: AuthStore };

function prepareProviderApiKeyCandidates(
  params: ProviderApiKeyCandidatesParams,
): UsageKeyCandidate[] {
  const { cfg, env, signal, allowAuthProfileStore } = params.state;
  signal?.throwIfAborted();
  const store = allowAuthProfileStore ? params.state.store : undefined;
  const required = params.state.requiredAuthProfileId;
  if (required) {
    if (!store) {
      return [];
    }
    const compatible = params.providerIds.some((provider) =>
      resolveUsageProfileIds(params.state, store, normalizeProviderId(provider)).includes(required),
    );
    return compatible ? [{ profileId: required, store }] : [];
  }
  const selected = new Set<string>();
  const rotation: string[] = [];
  let directIndex: number | undefined;
  let direct = params.envDirect?.map(normalizeSecretInput).find(Boolean);
  for (const providerId of params.providerIds) {
    direct ??= resolveEnvApiKey(providerId, env)?.apiKey;
    const reference =
      store && resolveProviderEntryApiKeyProfileReference({ cfg, provider: providerId, store });
    if (reference?.kind !== "profile" && reference?.kind !== "profile-incompatible") {
      direct ??= resolveUsableCustomProviderApiKey({ cfg, provider: providerId, env })?.apiKey;
    }
    // Preserve provider order between explicit choices. Ordinary rotation
    // only starts once every selected account has been considered.
    if (direct) {
      directIndex ??= selected.size;
    }
    if (!store) {
      if (direct) {
        break;
      }
      continue;
    }

    const provider = normalizeProviderId(providerId);
    let order = resolveUsageProfileIds(params.state, store, provider);
    // Usage endpoints still require provider ownership when inference URLs match.
    if (
      reference?.kind === "profile" &&
      resolveAuthProfileEligibility({ cfg, provider, store, profileId: reference.profileId })
        .eligible
    ) {
      const { profileId } = reference;
      const unavailableUntil = (id: string) =>
        resolveProfileUnusableUntil(readAuthProfileUsageStats(store, id) ?? {}) ?? 0;
      const until = unavailableUntil(profileId);
      if (until > Date.now()) {
        // Keep cooling accounts in recovery order within their own provider.
        const index = order.findIndex((id) => unavailableUntil(id) >= until);
        order = order.toSpliced(index < 0 ? order.length : index, 0, profileId);
      } else {
        selected.add(profileId);
      }
    }
    rotation.push(...order);
  }
  const candidates: UsageKeyCandidate[] = store
    ? dedupeProfileIds([...selected, ...rotation]).map((profileId) => ({ profileId, store }))
    : [];
  if (direct) {
    candidates.splice(directIndex ?? 0, 0, direct);
  }
  return candidates;
}

function resolveLegacyProviderApiKeyCandidatesFromConfigAndStore(
  params: ProviderApiKeyCandidatesParams,
): string[] {
  warnPluginSdkDeprecation({
    family: "provider-usage-auth",
    method: "resolveApiKeyFromConfigAndStore",
    replacement: "resolveApiKeyCandidatesFromConfigAndStore",
  });
  if (params.state.allowAuthProfileStore && !params.state.store) {
    params.state.store = ensureAuthProfileStore(params.state.agentDir, {
      allowKeychainPrompt: false,
    });
  }
  const candidates: string[] = [];
  for (const candidate of prepareProviderApiKeyCandidates(params)) {
    if (typeof candidate === "string") {
      candidates.push(candidate);
      continue;
    }
    const { store, profileId } = candidate;
    const credential = store.profiles[profileId];
    if (!credential || (credential.type !== "api_key" && credential.type !== "token")) {
      continue;
    }
    const value = normalizeSecretInput(
      credential.type === "api_key" ? credential.key : credential.token,
    );
    if (value && !isNonSecretApiKeyMarker(value)) {
      candidates.push(value);
    }
  }
  return normalizeUniqueStringEntries(candidates);
}

async function resolveProviderApiKeyCandidatesFromConfigAndStore(
  params: ProviderApiKeyCandidatesParams,
): Promise<string[]> {
  if (params.state.allowAuthProfileStore) {
    await resolveUsageAuthStore(params.state);
  }
  const candidates: string[] = [];
  for (const candidate of prepareProviderApiKeyCandidates(params)) {
    if (typeof candidate === "string") {
      candidates.push(candidate);
      continue;
    }
    const { store, profileId } = candidate;
    const credential = store.profiles[profileId];
    if (!credential || (credential.type !== "api_key" && credential.type !== "token")) {
      continue;
    }
    let resolved: Awaited<ReturnType<typeof resolveApiKeyForProfile>>;
    try {
      resolved = await resolveApiKeyForProfile({
        cfg: params.state.cfg,
        store,
        profileId,
        agentDir: params.state.agentDir,
        ...(params.state.requiredAuthProfileId ? { allowProfileFallback: false } : {}),
        ...(params.state.signal ? { signal: params.state.signal } : {}),
      });
      params.state.signal?.throwIfAborted();
    } catch {
      params.state.signal?.throwIfAborted();
      continue;
    }
    if (
      params.state.requiredAuthProfileId &&
      (resolved?.profileId !== profileId || resolved.provider !== credential.provider)
    ) {
      continue;
    }
    const value = normalizeSecretInput(resolved?.apiKey);
    if (value && !isNonSecretApiKeyMarker(value)) {
      // Hooks can pick any candidate. Attribute only the key they actually return.
      if (
        resolved?.profileId === profileId &&
        resolved.provider === credential.provider &&
        !candidates.includes(value)
      ) {
        (params.state.profileByKey ??= new Map()).set(value, profileId);
      }
      candidates.push(value);
    }
  }
  return normalizeUniqueStringEntries(candidates);
}

function normalizeProviderIds(providerIds: Iterable<string | undefined>): string[] {
  return normalizeUniqueStringEntries(
    Array.from(providerIds, (providerId) => (providerId ? normalizeProviderId(providerId) : "")),
  );
}

function isUsageProviderManifestEligible(params: {
  plugin: PluginManifestRecord;
  state: UsageAuthState;
}): boolean {
  const normalizedConfig = normalizePluginsConfig(params.state.cfg.plugins);
  if (
    !passesManifestOwnerBasePolicy({
      plugin: params.plugin,
      normalizedConfig,
    })
  ) {
    return false;
  }
  if (params.plugin.origin !== "workspace") {
    return true;
  }
  return isActivatedManifestOwner({
    plugin: params.plugin,
    normalizedConfig,
    rootConfig: params.state.cfg,
  });
}

function collectConfiguredCliRuntimeIds(cfg: OpenClawConfig): ReadonlySet<string> {
  const ids = new Set(normalizeProviderIds(collectConfiguredAgentHarnessRuntimes(cfg)));
  for (const ref of collectConfiguredModelRefValues(cfg)) {
    const parsed = parseModelCatalogRef(ref);
    if (parsed) {
      ids.add(normalizeProviderId(parsed.provider));
    }
  }
  return ids;
}

async function resolveOAuthToken(params: {
  state: UsageAuthState;
  provider: string;
  excludeProfileIds?: string[];
}): Promise<ProviderAuth | null> {
  params.state.signal?.throwIfAborted();
  if (!params.state.allowAuthProfileStore) {
    return null;
  }
  const store = await resolveUsageAuthStore(params.state);
  const profileIds = resolveUsageProfileIds(params.state, store, params.provider);
  const excludedProfileIds = new Set(params.excludeProfileIds ?? []);

  for (const profileId of profileIds) {
    if (excludedProfileIds.has(profileId)) {
      continue;
    }
    const cred = store.profiles[profileId];
    if (!cred || (cred.type !== "oauth" && cred.type !== "token")) {
      continue;
    }
    try {
      const resolved = await resolveApiKeyForProfile({
        cfg: params.state.cfg,
        store,
        profileId,
        agentDir: params.state.agentDir,
        allowProfileFallback: !params.state.requiredAuthProfileId,
      });
      params.state.signal?.throwIfAborted();
      if (
        !resolved ||
        (params.state.requiredAuthProfileId &&
          (resolved.provider !== cred.provider || resolved.profileId !== profileId))
      ) {
        continue;
      }
      const credential = resolved.credential ?? cred;
      if (
        params.state.requiredAuthProfileId &&
        params.state.onResolvedOAuthFingerprint &&
        credential.type === "oauth"
      ) {
        const fingerprint = fingerprintAuthProfileCredential({ profileId, credential });
        if (fingerprint) {
          params.state.onResolvedOAuthFingerprint(fingerprint);
        }
      }
      return {
        provider: params.provider,
        token: resolved.apiKey,
        authProfileId: resolved.profileId,
        ...(credential.type === "oauth" && credential.authFlow
          ? { authFlow: credential.authFlow }
          : {}),
        accountId: cred.type === "oauth" ? cred.accountId : undefined,
        ...(cred.type === "oauth" && cred.subscriptionType
          ? { subscriptionType: cred.subscriptionType }
          : {}),
        ...(cred.type === "oauth" && cred.rateLimitTier
          ? { rateLimitTier: cred.rateLimitTier }
          : {}),
        ...(cred.email ? { email: cred.email } : {}),
      };
    } catch {
      params.state.signal?.throwIfAborted();
    }
  }

  return null;
}

export async function resolveProviderAuths(params: {
  signal?: AbortSignal;
  requiredAuthProfileId?: string;
  onResolvedOAuthFingerprint?: (fingerprint: string) => void;
  providers: UsageProviderId[];
  getStore?: () => AuthStore | Promise<AuthStore>;
  store?: AuthStore;
  agentDir?: string;
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  onError?: (provider: UsageProviderId, error: unknown) => void;
}): Promise<ProviderAuth[]> {
  params.signal?.throwIfAborted();

  const stateBase = {
    signal: params.signal,
    requiredAuthProfileId: params.requiredAuthProfileId,
    onResolvedOAuthFingerprint: params.onResolvedOAuthFingerprint,
    cfg: params.config ?? getRuntimeConfig(),
    env: params.env ?? process.env,
    agentDir: params.agentDir,
  };
  const authProfileSourceState: UsageAuthState = {
    ...stateBase,
    allowAuthProfileStore: true,
    getStore: params.getStore,
    store: params.store,
  };
  const hasAuthProfileStoreSource =
    params.store !== undefined ||
    params.getStore !== undefined ||
    (await hasAnyAuthProfileStoreSourceAsync(params.agentDir));
  const auths: ProviderAuth[] = [];
  let configuredCliRuntimeIds: ReadonlySet<string> | undefined;

  for (const provider of params.providers) {
    params.signal?.throwIfAborted();
    try {
      const directCredentialState = { ...stateBase, allowAuthProfileStore: false };
      const providerIds = new Set(normalizeProviderIds([provider]));
      const providerIdSet = new Set(providerIds);
      const configuredCliBackends: string[] = [];
      try {
        const snapshot = loadManifestMetadataSnapshot({
          config: directCredentialState.cfg,
          env: directCredentialState.env,
        });
        for (const plugin of snapshot.plugins) {
          const pluginProviderIds = normalizeProviderIds(plugin.providers);
          if (!pluginProviderIds.some((providerId) => providerIdSet.has(providerId))) {
            continue;
          }
          if (!isUsageProviderManifestEligible({ plugin, state: directCredentialState })) {
            continue;
          }
          for (const providerId of pluginProviderIds) {
            providerIds.add(providerId);
          }
          const cliBackendIds = normalizeProviderIds(plugin.cliBackends ?? []);
          if (cliBackendIds.length > 0) {
            const configured = (configuredCliRuntimeIds ??= collectConfiguredCliRuntimeIds(
              directCredentialState.cfg,
            ));
            configuredCliBackends.push(...cliBackendIds.filter((id) => configured.has(id)));
          }
        }
      } catch {}
      const credentialProviderIds = [...providerIds];
      let hasDirectCredentialSource =
        prepareProviderApiKeyCandidates({
          state: directCredentialState,
          providerIds: credentialProviderIds,
        }).length > 0;
      if (!hasDirectCredentialSource) {
        const candidates = resolveProviderAuthEnvVarCandidatesCore({
          config: directCredentialState.cfg,
          env: {
            ...(process.env.VITEST ? process.env : {}),
            ...directCredentialState.env,
          },
        });
        hasDirectCredentialSource = normalizeProviderIds(credentialProviderIds).some(
          (providerId) => {
            const envVars = Object.hasOwn(candidates, providerId)
              ? candidates[providerId]
              : undefined;
            return (
              envVars?.some((envVar) =>
                Boolean(normalizeSecretInput(directCredentialState.env[envVar])),
              ) ?? false
            );
          },
        );
      }
      if (!hasDirectCredentialSource) {
        const usageProviderIds = new Set(normalizeProviderIds(credentialProviderIds));
        try {
          const snapshot = loadManifestMetadataSnapshot({
            config: directCredentialState.cfg,
            env: directCredentialState.env,
          });
          hasDirectCredentialSource = snapshot.plugins.some((plugin) => {
            if (!isUsageProviderManifestEligible({ plugin, state: directCredentialState })) {
              return false;
            }
            return Object.entries(plugin.providerUsageAuthEnvVars ?? {}).some(
              ([providerId, envVars]) =>
                usageProviderIds.has(normalizeProviderId(providerId)) &&
                envVars.some((envVar) =>
                  Boolean(normalizeSecretInput(directCredentialState.env[envVar])),
                ),
            );
          });
        } catch {
          hasDirectCredentialSource = false;
        }
      }
      let allowAuthProfileStore = hasDirectCredentialSource;
      if (!allowAuthProfileStore && hasAuthProfileStoreSource) {
        const store = (authProfileSourceState.store ??=
          await (authProfileSourceState.getStore?.() ??
            ensureAuthProfileStoreWithoutExternalProfilesAsync(authProfileSourceState.agentDir, {
              allowKeychainPrompt: false,
            })));
        for (const credentialProvider of credentialProviderIds) {
          const profileIds = resolveUsageProfileIds(
            authProfileSourceState,
            store,
            credentialProvider,
          );
          if (
            profileIds.some((profileId) => {
              const cred = store.profiles[profileId];
              return cred?.type === "oauth" || cred?.type === "token" || cred?.type === "api_key";
            })
          ) {
            allowAuthProfileStore = true;
            break;
          }
        }
      }
      const state: UsageAuthState = {
        ...authProfileSourceState,
        allowAuthProfileStore,
      };
      if (allowAuthProfileStore || configuredCliBackends.length > 0) {
        if (state.getStore) {
          await resolveUsageAuthStore(state);
        }
        const pluginAuth = await resolveProviderUsageAuthWithPlugin({
          provider,
          config: state.cfg,
          env: state.env,
          context: {
            signal: state.signal,
            config: state.cfg,
            agentDir: state.agentDir,
            env: state.env,
            provider,
            configuredCliBackends,
            requiredAuthProfileId: state.requiredAuthProfileId,
            resolveApiKeyFromConfigAndStore: (options) =>
              resolveLegacyProviderApiKeyCandidatesFromConfigAndStore({
                state,
                providerIds: options?.providerIds ?? [provider],
                envDirect: options?.envDirect,
              })[0],
            resolveApiKeyCandidatesFromConfigAndStore: (options) =>
              resolveProviderApiKeyCandidatesFromConfigAndStore({
                state,
                providerIds: options?.providerIds ?? [provider],
                envDirect: options?.envDirect,
              }),
            resolveOAuthToken: async (options) => {
              const auth = await resolveOAuthToken({
                state,
                provider: options?.provider ?? provider,
                excludeProfileIds: options?.excludeProfileIds,
              });
              return auth ? projectUsageAuthToken(auth) : null;
            },
          },
        });
        params.signal?.throwIfAborted();
        if (pluginAuth) {
          if (!("handled" in pluginAuth)) {
            const auth = projectUsageAuthToken(pluginAuth);
            const profileId = state.profileByKey?.get(auth.token);
            if (!auth.authProfileId && profileId) {
              auth.authProfileId = profileId;
            }
            auths.push({ provider, ...auth });
          }
          continue;
        }
      }
      let fallbackAuth = await resolveOAuthToken({ state, provider });
      if (!fallbackAuth && !isOAuthOnlyUsageProvider(provider)) {
        const apiKey = (
          await resolveProviderApiKeyCandidatesFromConfigAndStore({
            state,
            providerIds: [provider],
          })
        )[0];
        if (apiKey) {
          const profileId = state.profileByKey?.get(apiKey);
          fallbackAuth = {
            provider,
            token: apiKey,
            ...(profileId ? { authProfileId: profileId } : {}),
          };
        }
      }
      params.signal?.throwIfAborted();
      if (fallbackAuth) {
        auths.push(fallbackAuth);
      }
    } catch (error) {
      params.signal?.throwIfAborted();
      if (!params.onError) {
        throw error;
      }
      params.onError(provider, error);
    }
  }

  return auths;
}
