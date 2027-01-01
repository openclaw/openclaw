import { AsyncLocalStorage } from "node:async_hooks";
import { resolveDefaultAgentDir } from "../agents/agent-scope-config.js";
import { externalCliDiscoveryForProviderAuth } from "../agents/auth-profiles/external-cli-discovery.js";
import { resolveAuthProfileOrder } from "../agents/auth-profiles/order.js";
import { resolveStoredCredentialReadOnlyAvailability } from "../agents/auth-profiles/read-only-availability.js";
import type { createAuthProfileStoreRuntime } from "../agents/auth-profiles/store.js";
import type { AuthProfileStore, AuthProfileCredential } from "../agents/auth-profiles/types.js";
import { resolveEnvApiKey } from "../agents/model-auth-env.js";
import { isNonSecretApiKeyMarker } from "../agents/model-auth-markers.js";
import { isAuthModeAllowedForModel } from "../agents/model-auth-policy.js";
import {
  profileTypeToAuthMode,
  resolveProviderEntryApiKeyProfileReference,
  resolveUsableCustomProviderApiKey,
} from "../agents/model-auth-provider-config.js";
import { resolveManagedSecretRefRuntimeProviderAuth } from "../agents/model-auth-runtime-config.js";
import { resolveDirectProviderCredentialMode } from "../agents/model-auth-runtime-shared.js";
import { resolveMergedModelProviderConfig } from "../config/model-provider-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolvePluginOwnedProviderAuthWith,
  resolveProviderAuthScope,
} from "./provider-auth-scope.js";
import { warnPluginSdkDeprecation } from "./sdk-deprecation.js";

type ProviderAuthProfileLookup = {
  provider: string;
  cfg?: OpenClawConfig;
  agentDir?: string;
  profileTypes?: readonly AuthProfileCredential["type"][];
  capability?: string;
  allowKeychainPrompt?: boolean;
  includeExternalCliAuth?: boolean;
};

type ProviderAuthProfileResolution = Omit<
  ProviderAuthProfileLookup,
  "profileTypes" | "capability"
> & {
  includePendingOAuthRefresh?: boolean;
};

type ProviderAuthProfileReadScope = {
  active: boolean;
  lookup?: ProviderAuthProfileLookup;
  onRead?: (params: Pick<ProviderAuthProfileLookup, "provider" | "cfg">) => void;
};

function prepareProviderAuthProfileResolution(params: ProviderAuthProfileResolution) {
  return {
    agentDir: params.agentDir?.trim() || resolveDefaultAgentDir(params.cfg ?? {}),
    externalCli: params.includeExternalCliAuth
      ? externalCliDiscoveryForProviderAuth({
          cfg: params.cfg,
          provider: params.provider,
          allowKeychainPrompt: params.allowKeychainPrompt,
        })
      : undefined,
    select: (store: AuthProfileStore) => ({
      store,
      profileIds: resolveAuthProfileOrder({
        cfg: params.cfg,
        store,
        provider: params.provider,
        includePendingOAuthRefresh: params.includePendingOAuthRefresh,
      }),
    }),
  };
}

export function createProviderAuthAvailability(
  authStore: Pick<
    ReturnType<typeof createAuthProfileStoreRuntime>,
    | "ensureAuthProfileStore"
    | "ensureAuthProfileStoreAsync"
    | "loadAuthProfileStoreWithoutExternalProfilesAsync"
    | "loadAuthProfileStoreForRuntimeAsync"
    | "findPersistedAuthProfileCredential"
    | "findPersistedAuthProfileCredentialAsync"
    | "loadAuthProfileStoreForSecretsRuntime"
    | "loadAuthProfileStoreWithoutExternalProfiles"
  >,
  resolveProviderRuntimePlugin?: Parameters<typeof resolvePluginOwnedProviderAuthWith>[1],
) {
  const {
    ensureAuthProfileStore,
    ensureAuthProfileStoreAsync,
    loadAuthProfileStoreWithoutExternalProfilesAsync,
    loadAuthProfileStoreForRuntimeAsync,
    findPersistedAuthProfileCredential,
    findPersistedAuthProfileCredentialAsync,
    loadAuthProfileStoreForSecretsRuntime,
    loadAuthProfileStoreWithoutExternalProfiles,
  } = authStore;
  const unavailableApiKeys = new AsyncLocalStorage<ProviderAuthProfileReadScope>();

  async function withProviderAuthProfileReadScope<T>(
    operation: () => Promise<T>,
    onRead?: ProviderAuthProfileReadScope["onRead"],
  ): Promise<T> {
    const scope: ProviderAuthProfileReadScope = { active: true, onRead };
    return await unavailableApiKeys.run(scope, async () => {
      try {
        return await operation();
      } finally {
        scope.active = false;
        scope.lookup = undefined;
        scope.onRead = undefined;
      }
    });
  }

  function apiKeyOnly(params: ProviderAuthProfileLookup): boolean {
    return params.profileTypes?.length === 1 && params.profileTypes[0] === "api_key";
  }

  function observeProfileRead(params: ProviderAuthProfileResolution): void {
    const scope = unavailableApiKeys.getStore();
    if (scope?.active) {
      scope.onRead?.(params);
    }
  }

  function isProviderApiKeyConfiguredFromStore(
    params: Pick<
      ProviderAuthProfileLookup,
      "provider" | "cfg" | "agentDir" | "profileTypes" | "capability"
    > & {
      acceptsApiKey?: (apiKey: string) => boolean;
      store?: AuthProfileStore;
    },
    persistedCredential?: AuthProfileCredential | null,
  ): boolean {
    if (resolveProviderAuthScope({ provider: params.provider, config: params.cfg }) === "plugin") {
      try {
        if (!resolveProviderRuntimePlugin) {
          return false;
        }
        const auth = resolvePluginOwnedProviderAuthWith(
          { provider: params.provider, config: params.cfg },
          resolveProviderRuntimePlugin,
        );
        const profileType = auth.mode === "api-key" ? "api_key" : auth.mode;
        return (
          !auth.nativeAuth &&
          (!params.profileTypes || params.profileTypes.includes(profileType)) &&
          isAuthModeAllowedForModel({
            provider: params.provider,
            mode: auth.mode,
            capability: params.capability,
          }) &&
          (!params.acceptsApiKey || params.acceptsApiKey(auth.apiKey))
        );
      } catch {
        return false;
      }
    }
    const agentDir = params.agentDir?.trim();
    if (params.acceptsApiKey) {
      const { acceptsApiKey, ...availability } = params;
      if (!isProviderApiKeyConfiguredFromStore(availability, persistedCredential)) {
        return false;
      }

      const providerConfig = resolveMergedModelProviderConfig(params.cfg, params.provider);
      const authoredApiKey = providerConfig?.apiKey;
      const store =
        params.store ??
        (agentDir ? ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }) : undefined);
      let profile =
        persistedCredential ??
        (typeof authoredApiKey === "string" ? store?.profiles[authoredApiKey.trim()] : undefined);
      if (!profile && store && providerConfig?.auth !== "api-key") {
        const [profileId] = params.store
          ? filterAuthProfileIds(
              store,
              resolveAuthProfileOrder({ cfg: params.cfg, store, provider: params.provider }),
              params,
            )
          : listUsableProviderAuthProfileIds(availability).profileIds;
        profile = profileId ? store.profiles[profileId] : undefined;
      }
      if (profile) {
        const credential =
          profile.type === "oauth"
            ? profile.access
            : profile.type === "token"
              ? (profile.token ??
                (profile.tokenRef?.source === "env" ? process.env[profile.tokenRef.id] : undefined))
              : (profile.key ??
                (profile.keyRef?.source === "env" ? process.env[profile.keyRef.id] : undefined));
        return credential === undefined || acceptsApiKey(credential);
      }

      const configParams = { cfg: params.cfg, provider: params.provider };
      const configKey =
        resolveManagedSecretRefRuntimeProviderAuth(configParams)?.apiKey ??
        resolveUsableCustomProviderApiKey(configParams)?.apiKey;
      const selectedKey =
        providerConfig?.auth === "api-key" && authoredApiKey !== undefined
          ? configKey
          : (resolveEnvApiKey(params.provider, process.env, { config: params.cfg })?.apiKey ??
            configKey);
      return selectedKey === undefined || acceptsApiKey(selectedKey);
    }

    if (params.cfg) {
      const allowsCredentialMode = (
        mode: ReturnType<typeof profileTypeToAuthMode>,
        authFlow?: string,
      ) =>
        (!params.profileTypes?.length ||
          params.profileTypes.some((profileType) => profileTypeToAuthMode(profileType) === mode)) &&
        (!params.capability ||
          isAuthModeAllowedForModel({
            provider: params.provider,
            capability: params.capability,
            mode,
            authFlow,
          }));
      const authoredApiKey = resolveMergedModelProviderConfig(params.cfg, params.provider)?.apiKey;
      const profileId = typeof authoredApiKey === "string" ? authoredApiKey.trim() : undefined;
      if (agentDir && profileId) {
        const credential =
          persistedCredential !== undefined
            ? (persistedCredential ?? undefined)
            : findPersistedAuthProfileCredential({ agentDir, profileId });
        if (credential) {
          const binding = resolveProviderEntryApiKeyProfileReference({
            cfg: params.cfg,
            provider: params.provider,
            store: { version: 1, profiles: { [profileId]: credential } },
          });
          if (binding.kind === "profile-incompatible") {
            return false;
          }
          if (binding.kind === "profile") {
            return (
              allowsCredentialMode(
                binding.mode,
                binding.credential.type === "oauth" ? binding.credential.authFlow : undefined,
              ) &&
              resolveStoredCredentialReadOnlyAvailability({
                credential: binding.credential,
                cfg: params.cfg,
                env: process.env,
              }) === true
            );
          }
        }
      }
      const configured = resolveUsableCustomProviderApiKey({
        cfg: params.cfg,
        provider: params.provider,
      });
      if (
        configured?.apiKey &&
        !isNonSecretApiKeyMarker(configured.apiKey) &&
        allowsCredentialMode(
          resolveDirectProviderCredentialMode({
            cfg: params.cfg,
            provider: params.provider,
            inferredMode: "api-key",
          }),
        )
      ) {
        return true;
      }
      const managed = resolveManagedSecretRefRuntimeProviderAuth({
        cfg: params.cfg,
        provider: params.provider,
      });
      if (managed?.apiKey && allowsCredentialMode(managed.mode)) {
        return true;
      }
    }
    if (
      resolveEnvApiKey(params.provider)?.apiKey &&
      (!params.capability ||
        isAuthModeAllowedForModel({
          provider: params.provider,
          capability: params.capability,
          mode: "api-key",
        }))
    ) {
      return true;
    }
    if (!agentDir) {
      return false;
    }
    const store =
      params.store ??
      ensureAuthProfileStore(agentDir, {
        allowKeychainPrompt: false,
      });
    const profileIds = resolveAuthProfileOrder({
      cfg: params.cfg,
      store,
      provider: params.provider,
      readinessMode: "read-only",
    });
    return filterAuthProfileIds(store, profileIds, params).length > 0;
  }

  /** @deprecated Use isProviderApiKeyConfiguredAsync. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  function isProviderApiKeyConfigured(
    params: Parameters<typeof isProviderApiKeyConfiguredFromStore>[0],
  ): boolean {
    warnPluginSdkDeprecation({
      family: "provider-auth",
      method: "isProviderApiKeyConfigured",
      replacement: "isProviderApiKeyConfiguredAsync",
    });
    return isProviderApiKeyConfiguredFromStore(params);
  }

  async function isProviderApiKeyConfiguredAsync(
    params: Parameters<typeof isProviderApiKeyConfigured>[0],
  ): Promise<boolean> {
    if (resolveProviderAuthScope({ provider: params.provider, config: params.cfg }) === "plugin") {
      return isProviderApiKeyConfiguredFromStore(params);
    }
    const agentDir = params.agentDir?.trim();
    const providerConfig = resolveMergedModelProviderConfig(params.cfg, params.provider);
    const apiKey = providerConfig?.apiKey;
    const profileId = typeof apiKey === "string" ? apiKey.trim() : undefined;
    const persistedCredential =
      agentDir && profileId
        ? ((await findPersistedAuthProfileCredentialAsync({ agentDir, profileId })) ?? null)
        : null;
    let store = params.store;
    if (
      params.acceptsApiKey &&
      !store &&
      agentDir &&
      !persistedCredential &&
      providerConfig?.auth !== "api-key"
    ) {
      store = await ensureAuthProfileStoreAsync(agentDir, { allowKeychainPrompt: false });
    }
    const prepared = { ...params, store: store ?? { version: 1, profiles: {} } };
    const configured = isProviderApiKeyConfiguredFromStore(prepared, persistedCredential);
    if (configured || store || !agentDir || persistedCredential) {
      return configured;
    }
    store = await ensureAuthProfileStoreAsync(agentDir, { allowKeychainPrompt: false });
    return isProviderApiKeyConfiguredFromStore({ ...params, store }, persistedCredential);
  }

  /** @deprecated Use listUsableProviderAuthProfileIdsAsync. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  function listUsableProviderAuthProfileIds(params: ProviderAuthProfileLookup): {
    agentDir: string;
    profileIds: string[];
  } {
    warnPluginSdkDeprecation({
      family: "auth-profile-sync-operations",
      method: "listUsableProviderAuthProfileIds",
      replacement: "await listUsableProviderAuthProfileIdsAsync()",
    });
    try {
      const { agentDir, profileIds, store } = resolveUsableProviderAuthProfiles(params);
      return { agentDir, profileIds: filterAuthProfileIds(store, profileIds, params) };
    } catch {
      return { agentDir: "", profileIds: [] };
    }
  }

  /** @deprecated Use isProviderAuthProfileConfiguredAsync. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  function isProviderAuthProfileConfigured(params: ProviderAuthProfileLookup): boolean {
    warnPluginSdkDeprecation({
      family: "auth-profile-sync-operations",
      method: "isProviderAuthProfileConfigured",
      replacement: "await isProviderAuthProfileConfiguredAsync()",
    });
    return listUsableProviderAuthProfileIds(params).profileIds.length > 0;
  }

  async function isProviderAuthProfileConfiguredAsync(
    params: ProviderAuthProfileLookup,
  ): Promise<boolean> {
    return (await listUsableProviderAuthProfileIdsAsync(params)).profileIds.length > 0;
  }

  async function listUsableProviderAuthProfileIdsAsync(params: ProviderAuthProfileLookup): Promise<{
    agentDir: string;
    profileIds: string[];
  }> {
    try {
      const { agentDir, profileIds, store } = await resolveUsableProviderAuthProfilesAsync(params);
      const eligible = filterAuthProfileIds(store, profileIds, params);
      const scope = unavailableApiKeys.getStore();
      if (scope?.active && apiKeyOnly(params) && eligible.length === 0) {
        scope.lookup = { ...params, agentDir };
      }
      return { agentDir, profileIds: eligible };
    } catch {
      return { agentDir: "", profileIds: [] };
    }
  }

  async function resolveProviderAuthProfileApiKey(
    params: ProviderAuthProfileLookup,
  ): Promise<string | undefined> {
    const scope = unavailableApiKeys.getStore();
    if (scope?.active && scope.lookup && apiKeyOnly(params)) {
      const lookup = scope.lookup;
      const agentDir = params.agentDir?.trim() || resolveDefaultAgentDir(params.cfg ?? {});
      if (
        lookup.provider === params.provider &&
        lookup.cfg === params.cfg &&
        lookup.agentDir === agentDir &&
        lookup.capability === params.capability &&
        Boolean(lookup.allowKeychainPrompt) === Boolean(params.allowKeychainPrompt) &&
        Boolean(lookup.includeExternalCliAuth) === Boolean(params.includeExternalCliAuth)
      ) {
        return undefined;
      }
    }
    const { resolveApiKeyForProfile } = await import("../agents/auth-profiles/oauth.js");
    const { agentDir, profileIds, store } = await resolveUsableProviderAuthProfilesAsync({
      ...params,
      includePendingOAuthRefresh: true,
    });
    if (!agentDir || profileIds.length === 0) {
      return undefined;
    }
    for (const profileId of filterAuthProfileIds(store, profileIds, params)) {
      const resolved = await resolveApiKeyForProfile({
        cfg: params.cfg,
        store,
        agentDir,
        profileId,
      });
      const credential = resolved?.credential ?? store.profiles[resolved?.profileId ?? profileId];
      if (
        resolved?.apiKey &&
        (!params.capability || (credential && acceptsCredential(credential, params)))
      ) {
        return resolved.apiKey;
      }
    }
    return undefined;
  }

  function resolveUsableProviderAuthProfiles(params: ProviderAuthProfileResolution): {
    agentDir: string;
    profileIds: string[];
    store: AuthProfileStore;
  } {
    observeProfileRead(params);
    const { agentDir, externalCli, select } = prepareProviderAuthProfileResolution(params);
    const selected = select(
      externalCli
        ? loadAuthProfileStoreForSecretsRuntime(agentDir, { externalCli })
        : loadAuthProfileStoreForSecretsRuntime(agentDir),
    );
    if (selected.profileIds.length > 0) {
      return { agentDir, ...selected };
    }
    return {
      agentDir,
      ...select(
        loadAuthProfileStoreWithoutExternalProfiles(agentDir, {
          allowKeychainPrompt: params.allowKeychainPrompt ?? false,
        }),
      ),
    };
  }

  async function resolveUsableProviderAuthProfilesAsync(
    params: ProviderAuthProfileResolution,
  ): Promise<{ agentDir: string; profileIds: string[]; store: AuthProfileStore }> {
    observeProfileRead(params);
    const { agentDir, externalCli, select } = prepareProviderAuthProfileResolution(params);
    const selected = select(
      await loadAuthProfileStoreForRuntimeAsync(agentDir, {
        readOnly: true,
        allowKeychainPrompt: false,
        ...(externalCli ? { externalCli } : {}),
      }),
    );
    if (selected.profileIds.length > 0) {
      return { agentDir, ...selected };
    }
    return {
      agentDir,
      ...select(
        await loadAuthProfileStoreWithoutExternalProfilesAsync(agentDir, {
          allowKeychainPrompt: params.allowKeychainPrompt ?? false,
        }),
      ),
    };
  }

  function acceptsCredential(
    credential: AuthProfileCredential,
    params: Pick<ProviderAuthProfileLookup, "provider" | "profileTypes" | "capability">,
  ): boolean {
    return (
      (!params.profileTypes?.length || params.profileTypes.includes(credential.type)) &&
      (!params.capability ||
        isAuthModeAllowedForModel({
          provider: params.provider,
          capability: params.capability,
          mode: profileTypeToAuthMode(credential.type),
          authFlow: credential.type === "oauth" ? credential.authFlow : undefined,
        }))
    );
  }

  function filterAuthProfileIds(
    store: AuthProfileStore,
    profileIds: readonly string[],
    params: Pick<ProviderAuthProfileLookup, "provider" | "profileTypes" | "capability">,
  ): string[] {
    return profileIds.filter((profileId) => {
      const credential = store.profiles[profileId];
      return credential !== undefined && acceptsCredential(credential, params);
    });
  }

  return {
    withProviderAuthProfileReadScope,
    isProviderApiKeyConfigured,
    isProviderApiKeyConfiguredAsync,
    listUsableProviderAuthProfileIds,
    listUsableProviderAuthProfileIdsAsync,
    isProviderAuthProfileConfigured,
    isProviderAuthProfileConfiguredAsync,
    resolveProviderAuthProfileApiKey,
  };
}
