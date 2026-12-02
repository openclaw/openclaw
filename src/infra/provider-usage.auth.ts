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
import { isStoredCredentialCompatibleWithAuthProvider } from "../agents/auth-profiles/order.js";
import { collectConfiguredAgentHarnessRuntimes } from "../agents/harness-runtimes.js";
import { resolveEnvApiKey } from "../agents/model-auth-env.js";
import { isNonSecretApiKeyMarker } from "../agents/model-auth-markers.js";
import { resolveManagedSecretRefRuntimeProviderAuth } from "../agents/model-auth-runtime-config.js";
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
import { attachProviderAuthAuthority } from "../plugins/provider-auth-authority.js";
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
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  agentDir?: string;
  allowAuthProfileStore: boolean;
  getStore?: () => AuthStore | Promise<AuthStore>;
  store?: AuthStore;
  managedApiKeys?: Map<string, string>;
};

function retainManagedUsageAuth(auth: ProviderAuth, state: UsageAuthState): ProviderAuth {
  // Hooks may encode credential candidates in their returned token. Retain the
  // managed inputs' owner checks independently of that provider-owned encoding.
  const managedApiKeys = state.managedApiKeys;
  return attachProviderAuthAuthority(
    auth,
    managedApiKeys?.size
      ? () => {
          for (const [provider, apiKey] of managedApiKeys) {
            const current = resolveManagedSecretRefRuntimeProviderAuth({
              cfg: state.cfg,
              provider,
            });
            if (current?.apiKey !== apiKey) {
              throw new Error(
                "Managed provider credential is no longer current. Refresh the usage report and retry with the current credentials.",
              );
            }
          }
        }
      : undefined,
  );
}

async function resolveUsageAuthStore(state: UsageAuthState): Promise<AuthStore> {
  state.store ??= await (state.getStore?.() ??
    ensureAuthProfileStoreAsync(state.agentDir, {
      allowKeychainPrompt: false,
    }));
  return state.store;
}

function resolveProviderApiKeyFromConfig(params: {
  state: UsageAuthState;
  providerIds: string[];
  envDirect?: Array<string | undefined>;
}): string | undefined {
  params.state.signal?.throwIfAborted();
  const envDirect = params.envDirect?.map(normalizeSecretInput).find(Boolean);
  if (envDirect) {
    return envDirect;
  }

  for (const providerId of params.providerIds) {
    const envKey = resolveEnvApiKey(providerId, params.state.env)?.apiKey;
    if (envKey) {
      return envKey;
    }
    const runtimeKey = resolveManagedSecretRefRuntimeProviderAuth({
      cfg: params.state.cfg,
      provider: providerId,
    })?.apiKey;
    if (runtimeKey) {
      params.state.managedApiKeys?.set(providerId, runtimeKey);
      return runtimeKey;
    }
    const key = resolveUsableCustomProviderApiKey({
      cfg: params.state.cfg,
      provider: providerId,
      env: params.state.env,
    })?.apiKey;
    if (key) {
      return key;
    }
  }
  return undefined;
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

function prepareProviderApiKeyCandidates(params: ProviderApiKeyCandidatesParams) {
  const configKey = resolveProviderApiKeyFromConfig(params);
  const candidates = configKey ? [configKey] : [];
  if (!params.state.allowAuthProfileStore) {
    return { candidates };
  }
  const store = params.state.store;
  if (!store) {
    return { candidates };
  }
  const profileIds = normalizeProviderIds(params.providerIds).flatMap((provider) =>
    resolveUsageProfileIds(params.state, store, provider),
  );
  return { candidates, store, profileIds };
}

function resolveLegacyProviderApiKeyCandidatesFromConfigAndStore(
  params: ProviderApiKeyCandidatesParams,
): string[] {
  warnPluginSdkDeprecation({
    family: "provider-usage-auth",
    method: "resolveApiKeyFromConfigAndStore",
    replacement: "resolveApiKeyCandidatesFromConfigAndStore",
  });
  // Only the deprecated synchronous plugin callback loads credentials here.
  if (params.state.allowAuthProfileStore && !params.state.store) {
    params.state.store = ensureAuthProfileStore(params.state.agentDir, {
      allowKeychainPrompt: false,
    });
  }
  const { candidates, store, profileIds } = prepareProviderApiKeyCandidates(params);
  if (!store) {
    return candidates;
  }
  const credentials = profileIds
    .map((id) => store.profiles[id])
    .filter((profile) => profile?.type === "api_key" || profile?.type === "token");
  for (const credential of credentials) {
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
  const { candidates, store, profileIds } = prepareProviderApiKeyCandidates(params);
  if (!store) {
    return candidates;
  }
  for (const profileId of dedupeProfileIds(profileIds)) {
    const credential = store.profiles[profileId];
    if (!credential || (credential.type !== "api_key" && credential.type !== "token")) {
      continue;
    }
    let resolved: Awaited<ReturnType<typeof resolveApiKeyForProfile>>;
    try {
      // Candidate classification must see SecretRef-backed values too; reading
      // profile fields directly would silently skip the secure storage path.
      resolved = await resolveApiKeyForProfile({
        cfg: params.state.cfg,
        store,
        profileId,
        agentDir: params.state.agentDir,
      });
      params.state.signal?.throwIfAborted();
    } catch {
      params.state.signal?.throwIfAborted();
      // Preserve the remaining credential candidates when one SecretRef fails.
      continue;
    }
    const value = normalizeSecretInput(resolved?.apiKey);
    if (value && !isNonSecretApiKeyMarker(value)) {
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

/** Runtime and model-ref provider ids that config routes agent turns through. */
function collectConfiguredCliRuntimeIds(cfg: OpenClawConfig): ReadonlySet<string> {
  const ids = new Set(normalizeProviderIds(collectConfiguredAgentHarnessRuntimes(cfg)));
  // Legacy `<backend>/<model>` refs select the backend by provider prefix.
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
        // Reuse the already-resolved config snapshot for token/ref resolution so
        // usage snapshots don't trigger a second ambient getRuntimeConfig() call.
        cfg: params.state.cfg,
        store,
        profileId,
        agentDir: params.state.agentDir,
        allowProfileFallback: !params.state.requiredAuthProfileId,
      });
      params.state.signal?.throwIfAborted();
      if (
        !resolved ||
        (params.state.requiredAuthProfileId && resolved.provider !== cred.provider)
      ) {
        continue;
      }
      const credential = resolved.credential ?? cred;
      return {
        provider: params.provider,
        token: resolved.apiKey,
        authProfileId: resolved.profileId,
        ...(credential.type === "oauth" && credential.authFlow
          ? { authFlow: credential.authFlow }
          : {}),
        accountId: cred.type === "oauth" ? cred.accountId : undefined,
        // Plan metadata is captured at external CLI sync time; runtime usage
        // fetches must not re-read CLI keychains, so the stored profile is the
        // only prompt-free source for plan labels.
        ...(cred.type === "oauth" && cred.subscriptionType
          ? { subscriptionType: cred.subscriptionType }
          : {}),
        ...(cred.type === "oauth" && cred.rateLimitTier
          ? { rateLimitTier: cred.rateLimitTier }
          : {}),
        // Token credentials carry an email too; oauth-only gating would drop
        // identity for static bearer profiles whose tokens expose no claims.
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
  // Credential-source gate (#69479): resolving plugin usage auth imports the
  // provider plugin's runtime, so a provider with no config/env/profile-store
  // credential source must be skipped before that import — otherwise every
  // usage read cold-loads plugin runtime just to learn there is nothing to auth.
  // A caller-prepared store is itself the source; only probe disk without one.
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
      // A configured CLI backend owns its login outside OpenClaw, so it is a
      // credential source for its plugin's usage hook even with no env or profile.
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
      } catch {
        // Credential-source checks are an optimization gate; preserve usage fallback
        // behavior if manifest discovery is unavailable in a constrained environment.
      }
      const credentialProviderIds = [...providerIds];
      let hasDirectCredentialSource = Boolean(
        resolveProviderApiKeyFromConfig({
          state: directCredentialState,
          providerIds: credentialProviderIds,
        }),
      );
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
              return (
                cred?.type === "oauth" ||
                cred?.type === "token" ||
                // A provider hook may route an API key to a separate billing endpoint
                // even when generic usage fallback for the provider stays OAuth-only.
                cred?.type === "api_key"
              );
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
        managedApiKeys: new Map(),
      };
      if (allowAuthProfileStore || configuredCliBackends.length > 0) {
        // Legacy callbacks are synchronous, so capture the caller-owned store before invocation.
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
            // Provider-owned hooks may route API keys to a different billing endpoint
            // even when generic fallback for this usage provider remains OAuth-only.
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
            auths.push(
              retainManagedUsageAuth(
                {
                  provider,
                  ...projectUsageAuthToken(pluginAuth),
                },
                state,
              ),
            );
          }
          continue;
        }
      }
      // An unhandled hook's candidates do not authorize the fallback credential.
      state.managedApiKeys?.clear();
      let fallbackAuth = await resolveOAuthToken({ state, provider });
      if (!fallbackAuth && !isOAuthOnlyUsageProvider(provider)) {
        const apiKey = (
          await resolveProviderApiKeyCandidatesFromConfigAndStore({
            state,
            providerIds: [provider],
          })
        )[0];
        if (apiKey) {
          fallbackAuth = { provider, token: apiKey };
        }
      }
      params.signal?.throwIfAborted();
      if (fallbackAuth) {
        auths.push(retainManagedUsageAuth(fallbackAuth, state));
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
