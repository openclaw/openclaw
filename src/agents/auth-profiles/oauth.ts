import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { getRuntimeConfig, getRuntimeConfigSourceSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { parseSecretRef } from "../../config/types.secrets.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { secretRefKey } from "../../secrets/ref-contract.js";
import { resolveAuthProfileSecretOwnerId } from "../../secrets/runtime-auth-profile-owner.js";
import {
  findActiveDegradedSecretOwner,
  SecretSurfaceUnavailableError,
} from "../../secrets/runtime-degraded-state.js";
import { isUserModelAuthProfileId } from "../../state/user-model-account-id.js";
import { normalizeOptionalSecretInput } from "../../utils/normalize-secret-input.js";
import { resolveRegisteredAgentIdForDir } from "../agent-dir-registry.js";
import { resolveProviderIdForAuth } from "../provider-auth-aliases.js";
import { authProfilesLog, CLAUDE_CLI_PROFILE_ID } from "./constants.js";
import {
  evaluateStoredCredentialEligibility,
  resolveTokenExpiryState,
} from "./credential-state.js";
import { formatAuthDoctorHint } from "./doctor.js";
import { createOAuthManager } from "./oauth-manager.js";
import { refreshOAuthCredential } from "./oauth-provider-operations.js";
import {
  OAuthManagerRefreshError,
  isSettledOAuthRefreshFailure,
  markOAuthRefreshFailureSettled,
  OAuthRefreshFailureError,
  OAuthRefreshOwnerError,
} from "./oauth-refresh-failure.js";
import { resolveSharedAuthStorePath } from "./path-resolve.js";
import { serializeAuthProfileCredential } from "./persisted-credential.js";
import { withPersonalAuthProfileStore, type PersonalAuthProfileStore } from "./personal-store.js";
import { assertNoOAuthSecretRefPolicyViolations } from "./policy.js";
import { clearLastGoodProfileWithLock } from "./profiles.js";
import { suggestOAuthProfileIdForLegacyDefault } from "./repair.js";
import {
  getRuntimeAuthProfileStoreCredentialsRevision,
  getRuntimeAuthProfileStoreSnapshotCore,
  listOwnedRuntimeAuthProfileStoreSnapshots,
  updateRuntimeAuthProfileStoreSnapshot,
} from "./runtime-snapshots.js";
import {
  getSetupCredentialRuntimeProfile,
  getSetupSharedCredentialScope,
  isSetupCredentialAccessible,
  type SetupSharedCredentialScope,
} from "./setup-access.js";
import { assertAuthProfileStoreAgentOwner } from "./sqlite.js";
import {
  findPersistedAuthProfileCredentialAsync,
  loadAuthProfileStoreForRuntimeAsync,
  loadAuthProfileStoreWithoutExternalProfilesAsync,
  prepareAuthProfileCredentialRead,
  resolvePersistedAuthProfileOwnerAgentDirAsync,
} from "./store-runtime.js";
import { getScopedAuthProfileEnv, resolveRuntimeAuthProfileAgentDir } from "./store.js";
import type { AuthProfileCredential, AuthProfileStore, OAuthCredential } from "./types.js";

function isProfileConfigCompatible(params: {
  cfg?: OpenClawConfig;
  profileId: string;
  provider: string;
  mode: "api_key" | "token" | "oauth";
}): boolean {
  const profileConfig = params.cfg?.auth?.profiles?.[params.profileId];
  return (
    !profileConfig ||
    (profileConfig.provider === params.provider &&
      (profileConfig.mode === params.mode ||
        ((profileConfig.mode === "oauth" || profileConfig.mode === "token") &&
          (params.mode === "oauth" || params.mode === "token"))))
  );
}

type ResolveApiKeyForProfileResult = {
  apiKey: string;
  provider: string;
  email?: string;
  profileId: string;
  profileType: AuthProfileCredential["type"];
  credential?: AuthProfileCredential;
  readCurrentCredential: (() => AuthProfileCredential | undefined) | null;
};

function buildApiKeyProfileResult(
  params: Omit<ResolveApiKeyForProfileResult, "readCurrentCredential"> &
    Partial<Pick<ResolveApiKeyForProfileResult, "readCurrentCredential">>,
): ResolveApiKeyForProfileResult {
  const result = {
    apiKey: params.apiKey,
    provider: params.provider,
    email: params.email,
  };
  for (const key of ["profileId", "profileType", "credential", "readCurrentCredential"] as const) {
    Object.defineProperty(result, key, {
      value: key === "readCurrentCredential" ? (params[key] ?? null) : params[key],
      enumerable: false,
    });
  }
  return result as ResolveApiKeyForProfileResult;
}

function isRefreshTokenReusedError(error: unknown): boolean {
  const message = normalizeLowercaseStringOrEmpty(formatErrorMessage(error));
  return (
    message.includes("refresh_token_reused") ||
    message.includes("refresh token has already been used") ||
    message.includes("already been used to generate a new access token")
  );
}

type ResolveApiKeyForProfileParams = {
  cfg?: OpenClawConfig;
  store: AuthProfileStore;
  profileId: string;
  agentDir?: string;
  forceRefresh?: boolean;
  allowProfileFallback?: boolean;
  signal?: AbortSignal;
  validateOAuthCredential?: (credential: OAuthCredential) => void;
  assertRefreshAdmission?: () => void;
};

type SecretDefaults = NonNullable<OpenClawConfig["secrets"]>["defaults"];

const offlineEmbeddingAgent = new AsyncLocalStorage<{ agentDir?: string }>();

export async function withEmbeddingAccountLookup<T>(
  agentDir: string | undefined,
  lookup: () => Promise<T>,
) {
  const { holdsOfflineLocalState } = await import("../../cli/local-state-owner.js");
  if (
    !agentDir ||
    getScopedAuthProfileEnv() ||
    !holdsOfflineLocalState(["memory.cli", "memory.search.owner"])
  ) {
    return lookup();
  }
  const agentId = resolveRegisteredAgentIdForDir(agentDir);
  if (!agentId) {
    throw new Error("Cannot identify the selected agent for offline embedding credentials.");
  }
  assertAuthProfileStoreAgentOwner(agentDir, agentId);
  const { getActiveSecretsRuntimeConfigSnapshot } = await import("../../secrets/runtime-state.js");
  if (getActiveSecretsRuntimeConfigSnapshot()) {
    return lookup();
  }
  const scope: { agentDir?: string } = { agentDir };
  try {
    return await offlineEmbeddingAgent.run(scope, lookup);
  } finally {
    scope.agentDir = undefined;
  }
}

export async function refreshOAuthCredentialForRuntime(params: {
  credential: OAuthCredential;
  cfg?: OpenClawConfig;
}): Promise<OAuthCredential | null> {
  const refreshed = await refreshOAuthCredential(params.credential, { cfg: params.cfg });
  return refreshed
    ? {
        ...params.credential,
        ...refreshed,
        type: "oauth",
      }
    : null;
}

const oauthManager = createOAuthManager();

async function resolveOAuthProfileAccess(
  params: ResolveApiKeyForProfileParams,
  credential: OAuthCredential,
  personalStore?: PersonalAuthProfileStore,
): Promise<ResolveApiKeyForProfileResult | null> {
  const readCurrentCredential =
    !personalStore && credential.authFlow === "chatgpt-token-sharing"
      ? await prepareAuthProfileCredentialRead(params)
      : null;
  const resolved = await oauthManager.resolveOAuthAccess({
    personalStore,
    store: params.store,
    profileId: params.profileId,
    credential,
    agentDir: params.agentDir,
    cfg: params.cfg,
    forceRefresh: params.forceRefresh,
    validateCredential: params.validateOAuthCredential,
    assertRefreshAdmission: params.assertRefreshAdmission,
    signal: params.signal,
  });
  return resolved
    ? buildApiKeyProfileResult({
        apiKey: resolved.apiKey,
        provider: resolved.credential.provider,
        email: resolved.credential.email ?? credential.email,
        profileId: params.profileId,
        profileType: credential.type,
        credential: resolved.credential,
        readCurrentCredential: personalStore?.readCurrentCredential ?? readCurrentCredential,
      })
    : null;
}

async function tryResolveOAuthProfile(
  params: ResolveApiKeyForProfileParams,
): Promise<ResolveApiKeyForProfileResult | null> {
  const { cfg, store, profileId } = params;
  if (profileId === CLAUDE_CLI_PROFILE_ID) {
    return null;
  }
  const cred = store.profiles[profileId];
  if (
    !cred ||
    cred.type !== "oauth" ||
    !isSetupCredentialAccessible({ profileId, credential: cred, agentDir: params.agentDir })
  ) {
    return null;
  }
  if (
    !isProfileConfigCompatible({
      cfg,
      profileId,
      provider: cred.provider,
      mode: cred.type,
    })
  ) {
    return null;
  }

  const resolved = await resolveOAuthProfileAccess(params, cred);
  params.signal?.throwIfAborted();
  return resolved;
}

function canonicalPersistedCredential(
  credential: AuthProfileCredential,
  defaults: SecretDefaults | undefined,
): AuthProfileCredential {
  const persisted = serializeAuthProfileCredential(credential);
  if (persisted.type === "api_key" && !persisted.keyRef) {
    const ref = parseSecretRef(persisted.key, defaults);
    if (ref) {
      const { key: _key, ...rest } = persisted;
      return { ...rest, keyRef: ref };
    }
  }
  if (persisted.type === "token" && !persisted.tokenRef) {
    const ref = parseSecretRef(persisted.token, defaults);
    if (ref) {
      const { token: _token, ...rest } = persisted;
      return { ...rest, tokenRef: ref };
    }
  }
  return persisted;
}

function readMaterializedStaticSecret(
  credential: AuthProfileCredential,
  defaults: SecretDefaults | undefined,
): string | undefined {
  const raw =
    credential.type === "api_key"
      ? credential.key
      : credential.type === "token"
        ? credential.token
        : undefined;
  const normalized = normalizeOptionalSecretInput(raw);
  return normalized && !parseSecretRef(raw, defaults) ? normalized : undefined;
}

async function resolveScopedSharedCredentialValue(params: {
  scope: SetupSharedCredentialScope;
  profileId: string;
  storedProfile: AuthProfileCredential;
  storeVersion: number;
  refDefaults: SecretDefaults | undefined;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  const { scope, profileId, storedProfile } = params;
  const isScopeCurrent = () =>
    scope.isActive() &&
    scope.credentialsRevision === getRuntimeAuthProfileStoreCredentialsRevision();
  if (!isScopeCurrent()) {
    return undefined;
  }
  const sharedStore = await loadAuthProfileStoreWithoutExternalProfilesAsync(undefined);
  params.signal?.throwIfAborted();
  if (!isScopeCurrent()) {
    return undefined;
  }
  const sharedSource = sharedStore.profiles[profileId];
  if (!sharedSource || sharedSource.setup?.replacement) {
    return undefined;
  }
  const defaults = scope.sourceConfig.secrets?.defaults ?? params.refDefaults;
  const expected = canonicalPersistedCredential(sharedSource, defaults);
  if (!isDeepStrictEqual(canonicalPersistedCredential(storedProfile, defaults), expected)) {
    return undefined;
  }
  const sharedDatabasePath = resolveSharedAuthStorePath();
  let seenInActiveSnapshot = false;
  for (const entry of listOwnedRuntimeAuthProfileStoreSnapshots()) {
    const fromSharedOwner =
      entry.databasePath === sharedDatabasePath ||
      (entry.owner.kind === "resolved" &&
        entry.owner.sharedDatabasePath === sharedDatabasePath &&
        !entry.store.runtimeLocalProfileIds?.includes(profileId) &&
        !entry.store.runtimeExternalProfileIds?.includes(profileId));
    const candidate = fromSharedOwner ? entry.store.profiles[profileId] : undefined;
    if (
      !candidate ||
      !isDeepStrictEqual(canonicalPersistedCredential(candidate, defaults), expected)
    ) {
      continue;
    }
    seenInActiveSnapshot = true;
    const resolved = readMaterializedStaticSecret(candidate, defaults);
    if (resolved) {
      return resolved;
    }
  }
  if (seenInActiveSnapshot) {
    // Active runtime already observed this shared profile unmaterialized (degraded).
    return undefined;
  }
  try {
    const [{ prepareSecretsRuntimeSnapshot }, { getActiveSecretsRuntimeRefreshContext }] =
      await Promise.all([
        import("../../secrets/runtime.js"),
        import("../../secrets/runtime-state.js"),
      ]);
    const activeRefreshContext = getActiveSecretsRuntimeRefreshContext();
    const prepared = await prepareSecretsRuntimeSnapshot({
      config: scope.sourceConfig,
      ...(activeRefreshContext?.env ? { env: activeRefreshContext.env } : {}),
      agentDirs: [scope.agentDir],
      includeConfigRefs: false,
      ...(activeRefreshContext?.manifestRegistry
        ? { manifestRegistry: activeRefreshContext.manifestRegistry }
        : {}),
      allowUnavailableSecretOwners: true,
      loadAuthStore: () => ({
        version: params.storeVersion,
        profiles: { [profileId]: structuredClone(sharedSource) },
      }),
    });
    params.signal?.throwIfAborted();
    if (!isScopeCurrent() || prepared.authStoreCredentialsRevision !== scope.credentialsRevision) {
      return undefined;
    }
    const profile = prepared.authStores[0]?.store.profiles[profileId];
    return profile ? readMaterializedStaticSecret(profile, defaults) : undefined;
  } catch {
    params.signal?.throwIfAborted();
    return undefined;
  }
}

function authProfileSecretRefKey(
  profile: AuthProfileCredential,
  defaults: SecretDefaults | undefined,
): string | undefined {
  const ref =
    profile.type === "api_key"
      ? (parseSecretRef(profile.keyRef, defaults) ?? parseSecretRef(profile.key, defaults))
      : profile.type === "token"
        ? (parseSecretRef(profile.tokenRef, defaults) ?? parseSecretRef(profile.token, defaults))
        : null;
  return ref ? secretRefKey(ref) : undefined;
}

export async function resolveApiKeyForProfile(
  params: ResolveApiKeyForProfileParams,
): Promise<ResolveApiKeyForProfileResult | null> {
  const scopedParams = { ...params, agentDir: resolveRuntimeAuthProfileAgentDir(params.agentDir) };
  params.signal?.throwIfAborted();
  const resolved = isUserModelAuthProfileId(params.profileId)
    ? ((await withPersonalAuthProfileStore(params.profileId, (owner) =>
        resolveApiKeyForProfileOwned(scopedParams, owner),
      )) ?? null)
    : await resolveApiKeyForProfileOwned(scopedParams);
  params.signal?.throwIfAborted();
  return resolved;
}

async function resolveApiKeyForProfileOwned(
  params: ResolveApiKeyForProfileParams,
  personalStore?: PersonalAuthProfileStore,
): Promise<ResolveApiKeyForProfileResult | null> {
  params.signal?.throwIfAborted();
  const { cfg, store, profileId } = params;
  const storedProfile = personalStore
    ? (await personalStore.read()).profiles[profileId]
    : store.profiles[profileId];
  params.signal?.throwIfAborted();
  if (
    !storedProfile ||
    !isSetupCredentialAccessible({
      profileId,
      credential: storedProfile,
      agentDir: params.agentDir,
    })
  ) {
    return null;
  }
  if (profileId === CLAUDE_CLI_PROFILE_ID) {
    return null;
  }
  const configForRefResolution = cfg ?? getRuntimeConfig();
  const refDefaults = configForRefResolution.secrets?.defaults;
  const agentDir = params.agentDir;
  const setupProfile = getSetupCredentialRuntimeProfile({
    agentDir,
    profileId,
    profile: storedProfile,
  });
  const runtimeProfile =
    setupProfile === undefined
      ? getRuntimeAuthProfileStoreSnapshotCore(agentDir)?.profiles[profileId]
      : setupProfile;
  const inputRefKey = authProfileSecretRefKey(storedProfile, refDefaults);
  const runtimeRefKey = runtimeProfile
    ? authProfileSecretRefKey(runtimeProfile, refDefaults)
    : undefined;
  const published = Boolean(
    runtimeProfile &&
    (isDeepStrictEqual(runtimeProfile, storedProfile) ||
      (inputRefKey &&
        runtimeRefKey === inputRefKey &&
        runtimeProfile.type === storedProfile.type &&
        runtimeProfile.provider === storedProfile.provider)),
  );
  let cred = storedProfile;
  if (published && runtimeProfile?.type === "api_key" && storedProfile.type === "api_key") {
    const value = runtimeProfile.key;
    cred = { ...storedProfile, key: value };
  } else if (published && runtimeProfile?.type === "token" && storedProfile.type === "token") {
    const value = runtimeProfile.token;
    cred = { ...storedProfile, token: value };
  }
  if (
    !isProfileConfigCompatible({
      cfg,
      profileId,
      provider: cred.provider,
      mode: cred.type,
    })
  ) {
    return null;
  }

  assertNoOAuthSecretRefPolicyViolations({
    store,
    cfg: configForRefResolution,
    profileIds: [profileId],
    context: `auth profile ${profileId}`,
  });
  if (cred.type === "api_key" || cred.type === "token") {
    if (cred.type === "api_key") {
      if (!evaluateStoredCredentialEligibility({ credential: cred }).eligible) {
        return null;
      }
    } else {
      const expiryState = resolveTokenExpiryState(cred.expires);
      if (expiryState === "expired" || expiryState === "invalid_expires") {
        return null;
      }
    }
    const ownerId = resolveAuthProfileSecretOwnerId(params);
    const degraded = findActiveDegradedSecretOwner("account", ownerId);
    if (degraded && published) {
      throw new SecretSurfaceUnavailableError(degraded);
    }
    const inlineValue = cred.type === "api_key" ? cred.key : cred.token;
    const refKey = authProfileSecretRefKey(cred, refDefaults);
    let apiKey = !refKey || published ? normalizeOptionalSecretInput(inlineValue) : undefined;
    if (
      refKey &&
      cred.type === "api_key" &&
      agentDir &&
      offlineEmbeddingAgent.getStore()?.agentDir === agentDir &&
      !personalStore &&
      !storedProfile.setup?.replacement &&
      setupProfile === undefined &&
      (!runtimeProfile || isDeepStrictEqual(runtimeProfile, storedProfile))
    ) {
      apiKey = undefined;
      try {
        const { prepareSecretsRuntimeSnapshot } = await import("../../secrets/runtime.js");
        const snapshot = await prepareSecretsRuntimeSnapshot({
          config: getRuntimeConfigSourceSnapshot() ?? configForRefResolution,
          agentDirs: [agentDir],
          includeConfigRefs: false,
          loadAuthStore: async () => {
            const source = await findPersistedAuthProfileCredentialAsync({ agentDir, profileId });
            return {
              version: store.version,
              profiles:
                source && isDeepStrictEqual(source, storedProfile) ? { [profileId]: source } : {},
            };
          },
        });
        const profile = snapshot.authStores[0]?.store.profiles[profileId];
        apiKey =
          profile?.type === "api_key" ? normalizeOptionalSecretInput(profile.key) : undefined;
      } catch {
        params.signal?.throwIfAborted();
      }
    }
    if (
      refKey &&
      !apiKey &&
      agentDir &&
      !personalStore &&
      !storedProfile.setup?.replacement &&
      setupProfile === undefined &&
      !runtimeProfile
    ) {
      const sharedScope = getSetupSharedCredentialScope(agentDir);
      if (sharedScope) {
        apiKey = await resolveScopedSharedCredentialValue({
          scope: sharedScope,
          profileId,
          storedProfile,
          storeVersion: store.version,
          refDefaults,
          signal: params.signal,
        });
      }
    }
    if (refKey && !apiKey) {
      throw new SecretSurfaceUnavailableError({
        ownerKind: "account",
        ownerId,
        state: "unavailable",
        paths: [`auth-profiles.${profileId}.${cred.type === "api_key" ? "key" : "token"}`],
        refKeys: [refKey],
        reason: "secret reference was not materialized by the active runtime",
      });
    }
    if (!apiKey) {
      return null;
    }
    return buildApiKeyProfileResult({
      apiKey,
      provider: cred.provider,
      email: cred.email,
      profileId,
      profileType: cred.type,
      readCurrentCredential: personalStore?.readCurrentCredential,
    });
  }

  try {
    const resolved = await resolveOAuthProfileAccess(params, cred, personalStore);
    params.signal?.throwIfAborted();
    return resolved;
  } catch (error) {
    params.signal?.throwIfAborted();
    if (hasSqliteWorkerOutcomeUnknown(error) || error instanceof OAuthRefreshOwnerError) {
      throw error;
    }
    let settlementComplete = isSettledOAuthRefreshFailure(error);
    let refreshedStore =
      error instanceof OAuthManagerRefreshError
        ? error.getRefreshedStore()
        : personalStore
          ? await personalStore.read()
          : await loadAuthProfileStoreForRuntimeAsync(params.agentDir, {
              profileId,
              readOnly: true,
              allowKeychainPrompt: false,
            });
    const surfacedCause =
      error instanceof OAuthManagerRefreshError && error.cause ? error.cause : error;
    if (isRefreshTokenReusedError(surfacedCause)) {
      const ownerAgentDir = await resolvePersistedAuthProfileOwnerAgentDirAsync({
        agentDir: params.agentDir,
        profileId,
      });
      let clearedLastGood = false;
      try {
        await clearLastGoodProfileWithLock({
          provider: cred.provider,
          profileId,
          agentDir: ownerAgentDir,
        });
        clearedLastGood = true;
      } catch (cleanupError) {
        settlementComplete = false;
        authProfilesLog.warn("failed to clear stale OAuth last-good state after refresh failure", {
          error: formatErrorMessage(cleanupError),
        });
      }
      const snapshot =
        params.agentDir !== ownerAgentDir
          ? getRuntimeAuthProfileStoreSnapshotCore(params.agentDir)
          : undefined;
      if (snapshot) {
        const providerKey = resolveProviderIdForAuth(cred.provider);
        if (snapshot.lastGood?.[providerKey] === profileId) {
          delete snapshot.lastGood[providerKey];
          if (Object.keys(snapshot.lastGood).length === 0) {
            snapshot.lastGood = undefined;
          }
          updateRuntimeAuthProfileStoreSnapshot(snapshot, params.agentDir);
        }
      }
      if (clearedLastGood) {
        refreshedStore = personalStore
          ? await personalStore.read()
          : await loadAuthProfileStoreForRuntimeAsync(params.agentDir, {
              profileId,
              readOnly: true,
              allowKeychainPrompt: false,
            });
      }
    }
    const fallbackProfileId =
      params.allowProfileFallback === false
        ? null
        : suggestOAuthProfileIdForLegacyDefault({
            cfg,
            store: refreshedStore,
            provider: cred.provider,
            legacyProfileId: profileId,
          });
    if (fallbackProfileId && fallbackProfileId !== profileId) {
      try {
        const fallbackResolved = await tryResolveOAuthProfile({
          cfg,
          store: refreshedStore,
          profileId: fallbackProfileId,
          agentDir: params.agentDir,
          forceRefresh: params.forceRefresh,
          validateOAuthCredential: params.validateOAuthCredential,
          assertRefreshAdmission: params.assertRefreshAdmission,
          signal: params.signal,
        });
        params.signal?.throwIfAborted();
        if (fallbackResolved) {
          return fallbackResolved;
        }
      } catch {
        params.signal?.throwIfAborted();
      }
    }

    const message = formatErrorMessage(surfacedCause);
    const retryable = error instanceof OAuthRefreshFailureError && error.retryable === true;
    const hint = retryable
      ? undefined
      : await formatAuthDoctorHint({
          cfg,
          store: refreshedStore,
          provider: cred.provider,
          profileId,
        });
    const failure = new OAuthRefreshFailureError({
      provider: cred.provider,
      profileId,
      message:
        `OAuth token refresh failed for ${cred.provider}: ${message}. ` +
        (retryable ? "Please try again shortly." : "Please try again or re-authenticate.") +
        (hint ? `\n\n${hint}` : ""),
      cause: error,
    });
    if (settlementComplete) {
      markOAuthRefreshFailureSettled(failure);
    }
    throw failure;
  }
}
