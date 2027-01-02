import { isDeepStrictEqual } from "node:util";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolvePathViaExistingAncestorSync } from "../../infra/boundary-path.js";
import { isSqliteLockError } from "../../infra/sqlite-error-diagnostics.js";
import { warnPluginSdkDeprecation } from "../../plugins/sdk-deprecation.js";
import { isUserModelAuthProfileId } from "../../state/user-model-account-id.js";
import { removePersistedPluginModelCatalogCredentials } from "../plugin-model-catalog-credentials.js";
import { resolveProviderIdForAuth } from "../provider-auth-aliases.js";
import { replaceAuthProfileAuthorization } from "./authorization-lifetime.js";
import {
  listCandidateAuthProfileStores,
  loadCandidateAuthProfileStoreAsync,
} from "./candidate-stores.js";
import { normalizeAuthProfileCredential } from "./credential-normalize.js";
import { isPersistedExternalCliAuthProfile } from "./external-cli-sync.js";
import { withOAuthProfileLocks, type OAuthProfileLockKey } from "./oauth-profile-lock.js";
import {
  listOAuthRefreshGenerationPeers,
  removeOAuthRefreshGenerationPeers,
  type OAuthRefreshGenerationPeer,
} from "./oauth-refresh-peers.js";
import { prepareSharedAuthStoreOwnership } from "./path-resolve.async.js";
import { resolveSharedAuthStorePath } from "./path-resolve.js";
import { preparePersonalAuthProfileUsage } from "./personal-usage.js";
import { dedupeProfileIds, listProfilesForProvider } from "./profile-list.js";
import { removeRuntimeExternalProfileReferences } from "./runtime-external-profile-references.js";
import { resolveSharedMainAuthAgentDir } from "./shared-main-dir.js";
import { resolveAuthProfileDatabasePath } from "./sqlite.js";
import { logDroppedAuthProfileBookkeeping } from "./state-observation.js";
import {
  ensureAuthProfileStoreForLocalUpdate,
  loadAuthProfileStoreWithoutExternalProfilesAsync,
  resolvePersistedAuthProfileOwnerAgentDirAsync,
  saveAuthProfileStore,
  updateAuthProfileStoreWithLock,
} from "./store-runtime.js";
import { publishAuthProfileStoreUpdate } from "./store-update-publication.js";
import {
  createAuthProfileStoreUpdatePublisher,
  runAuthProfileStoreUpdate,
} from "./store-update.js";
import {
  isSharedMainAuthProfileAgentDir,
  resolveRuntimeAuthProfileAgentDir,
  applyScopedAuthReadThrough,
  getScopedAuthProfileEnv,
  getScopedSharedAuthStore,
} from "./store.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";
import { runAuthProfileUsage } from "./usage-lifecycle.js";
import { withAuthProfileUsage } from "./usage-write.js";
export {
  dedupeProfileIds,
  listProfilesForProvider,
  resolveSubscriptionAuthModeForProfiles,
} from "./profile-list.js";
export { upsertAuthProfileWithLock, upsertAuthProfileWithLockOrThrow } from "./upsert-with-lock.js";

const OAUTH_REMOVAL_MAX_ATTEMPTS = 3;

function listProviderAuthStateEntries<T>(
  entries: Record<string, T> | undefined,
  provider: string,
): Array<[string, T]> {
  const canonicalProvider = resolveProviderIdForAuth(provider);
  return Object.entries(entries ?? {})
    .filter(([key]) => resolveProviderIdForAuth(key) === canonicalProvider)
    .toSorted(([left], [right]) => left.localeCompare(right));
}

function replaceProviderAuthState<T>(
  entries: Record<string, T> | undefined,
  provider: string,
  value?: T,
): Record<string, T> | undefined {
  const canonicalProvider = resolveProviderIdForAuth(provider);
  const next = Object.fromEntries(
    Object.entries(entries ?? {}).filter(
      ([key]) => resolveProviderIdForAuth(key) !== canonicalProvider,
    ),
  ) as Record<string, T>;
  if (value !== undefined) {
    next[canonicalProvider] = value;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export class AuthProfileOrderStaleError extends Error {
  constructor(
    readonly profileId: string,
    readonly provider: string,
    readonly actualProvider?: string,
  ) {
    super(
      actualProvider === undefined
        ? `Auth profile "${profileId}" is no longer available; profile priority was not saved.`
        : `Auth profile "${profileId}" is for ${actualProvider}, not ${provider}; profile priority was not saved.`,
    );
    this.name = "AuthProfileOrderStaleError";
  }
}

export function collectExternalAuthProfileProviders(
  store: AuthProfileStore | null | undefined,
  profileIds: readonly string[] | null | undefined,
): Record<string, string> | undefined {
  if (!store || !profileIds?.length) {
    return undefined;
  }
  const external = new Set(store.runtimeExternalProfileIds ?? []);
  const persisted = new Set(store.runtimePersistedProfileIds ?? []);
  const providers: Record<string, string> = {};
  for (const profileId of profileIds) {
    if (persisted.has(profileId)) {
      continue;
    }
    const credential = store.profiles[profileId];
    if (!credential) {
      continue;
    }
    if (
      external.has(profileId) ||
      (credential.type === "oauth" && isPersistedExternalCliAuthProfile({ profileId, credential }))
    ) {
      providers[profileId] = credential.provider;
    }
  }
  return Object.keys(providers).length > 0 ? providers : undefined;
}

export async function setAuthProfileOrder(params: {
  agentDir?: string;
  provider: string;
  order?: string[] | null;
  sharedStoreWrite?: boolean;
  externalProfileProviders?: Readonly<Record<string, string>>;
  resolveProvider?: (provider: string, options?: { storedCredential?: boolean }) => string;
}): Promise<AuthProfileStore | null> {
  const resolveProvider =
    params.resolveProvider ??
    ((provider: string, options?: { storedCredential?: boolean }) =>
      resolveProviderIdForAuth(provider, options));
  const providerKey = resolveProvider(params.provider);
  const sanitized = params.order ? normalizeStringEntries(params.order) : [];
  const deduped = dedupeProfileIds(sanitized);
  const order = deduped.length > 0 ? deduped : undefined;

  return await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    sharedStoreWrite: params.sharedStoreWrite,
    ...(order ? { saveOptions: { preserveOrderProfileIds: order } } : {}),
    updater: (store, _owner, sharedStore) => {
      if (!order && listProviderAuthStateEntries(store.order, providerKey).length === 0) {
        return false;
      }
      if (order) {
        for (const profileId of order) {
          const credentialProvider =
            (Object.hasOwn(store.profiles, profileId)
              ? store.profiles[profileId]?.provider
              : undefined) ??
            (sharedStore && Object.hasOwn(sharedStore.profiles, profileId)
              ? sharedStore.profiles[profileId]?.provider
              : undefined) ??
            (params.externalProfileProviders &&
            Object.hasOwn(params.externalProfileProviders, profileId)
              ? params.externalProfileProviders[profileId]
              : undefined);
          if (credentialProvider === undefined) {
            throw new AuthProfileOrderStaleError(profileId, params.provider);
          }
          if (resolveProvider(credentialProvider, { storedCredential: true }) !== providerKey) {
            throw new AuthProfileOrderStaleError(profileId, params.provider, credentialProvider);
          }
        }
      }
      store.order = replaceProviderAuthState(store.order, providerKey, order);
      return true;
    },
  });
}

/** @deprecated Use upsertAuthProfileAsync. Removal is pending until published plugins have migrated. */
export function upsertAuthProfile(params: {
  profileId: string;
  credential: AuthProfileCredential;
  agentDir?: string;
}): void {
  warnPluginSdkDeprecation({
    family: "auth-profiles",
    method: "upsertAuthProfile",
    replacement: "upsertAuthProfileAsync",
  });
  const credential = normalizeAuthProfileCredential(params.credential);
  const store = ensureAuthProfileStoreForLocalUpdate(params.agentDir);
  store.profiles[params.profileId] = replaceAuthProfileAuthorization(credential);
  saveAuthProfileStore(store, params.agentDir, {
    filterExternalAuthProfiles: false,
    sharedStoreWrite: true,
    syncExternalCli: false,
  });
}

export async function upsertAuthProfileAsync(
  params: Parameters<typeof upsertAuthProfile>[0],
): Promise<void> {
  const credential = normalizeAuthProfileCredential(params.credential);
  const updated = await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    sharedStoreWrite: true,
    saveOptions: { filterExternalAuthProfiles: false, syncExternalCli: false },
    updater(store) {
      store.profiles[params.profileId] = credential;
      return true;
    },
  });
  if (!updated) {
    throw new Error("Failed to update auth profile store; retry when its writer is available.");
  }
}

function providerAuthStoreOwners(requestedAgentDir?: string): Array<string | undefined> {
  const agentDir = resolveRuntimeAuthProfileAgentDir(requestedAgentDir);
  const owners: Array<string | undefined> = [agentDir];
  if (
    agentDir &&
    !isSharedMainAuthProfileAgentDir(agentDir) &&
    resolveAuthProfileDatabasePath(agentDir) ===
      resolveAuthProfileDatabasePath(resolveSharedMainAuthAgentDir())
  ) {
    owners.unshift(undefined);
  }
  return owners;
}

export async function removeProviderAuthProfilesWithLock(params: {
  cfg?: OpenClawConfig;
  provider: string;
  agentDir?: string;
  profileIds?: readonly string[];
}): Promise<AuthProfileStore | null> {
  await prepareSharedAuthStoreOwnership(getScopedAuthProfileEnv());
  const owners = providerAuthStoreOwners(params.agentDir);
  for (let attempt = 0; attempt < OAUTH_REMOVAL_MAX_ATTEMPTS; attempt += 1) {
    const targets = await Promise.all(
      owners.map((owner) =>
        createAuthProfileRemovalTarget({
          agentDir: owner,
          ...(params.profileIds
            ? { profileIds: new Set(params.profileIds) }
            : { provider: params.provider }),
        }),
      ),
    );
    const result = await removeAuthProfileTargetsWithLocks(targets, params.cfg ?? {});
    if (result.kind === "updated") {
      return result.stores.at(-1) ?? null;
    }
    if (result.kind === "contention") {
      return null;
    }
  }
  return null;
}

function removeProfileReferences(
  store: AuthProfileStore,
  profileIds: ReadonlySet<string>,
  provider?: string,
): boolean {
  const next = { ...removeRuntimeExternalProfileReferences({ store, profileIds }) };
  if (provider !== undefined && next.order) {
    next.order = replaceProviderAuthState(next.order, provider);
  }
  if (provider !== undefined && next.lastGood) {
    next.lastGood = replaceProviderAuthState(next.lastGood, provider);
  }
  if (isDeepStrictEqual(store, next)) {
    return false;
  }
  Object.assign(store, next);
  return true;
}

type AuthProfileRemovalTarget = {
  agentDir?: string;
  databasePath: string;
  profileIds: ReadonlySet<string>;
  provider?: string;
  expectedProfiles: ReadonlyMap<string, AuthProfileCredential | undefined>;
};

function loadRemovalStore(agentDir?: string): Promise<AuthProfileStore> {
  return loadAuthProfileStoreWithoutExternalProfilesAsync(agentDir, {
    allowKeychainPrompt: false,
    inheritedAuthDir: agentDir,
  });
}

async function createAuthProfileRemovalTarget(params: {
  agentDir?: string;
  profileIds?: ReadonlySet<string>;
  provider?: string;
}): Promise<AuthProfileRemovalTarget> {
  const store = await loadRemovalStore(params.agentDir);
  const profileIds =
    params.profileIds ?? new Set(listProfilesForProvider(store, params.provider ?? ""));
  return {
    agentDir: params.agentDir,
    databasePath: resolvePathViaExistingAncestorSync(
      params.agentDir
        ? resolveAuthProfileDatabasePath(params.agentDir)
        : resolveSharedAuthStorePath(),
    ),
    profileIds,
    ...(params.provider ? { provider: params.provider } : {}),
    expectedProfiles: new Map(
      [...profileIds].map((profileId) => [profileId, store.profiles[profileId]]),
    ),
  };
}

function authProfileRemovalTargetMatches(
  target: AuthProfileRemovalTarget,
  store: AuthProfileStore,
): boolean {
  if (target.provider) {
    const currentProfileIds = new Set(listProfilesForProvider(store, target.provider));
    if (
      currentProfileIds.size !== target.profileIds.size ||
      [...currentProfileIds].some((profileId) => !target.profileIds.has(profileId))
    ) {
      return false;
    }
  }
  return [...target.expectedProfiles].every(([profileId, expected]) =>
    isDeepStrictEqual(store.profiles[profileId], expected),
  );
}

type AuthProfileRemovalResult =
  | { kind: "retry" }
  | { kind: "contention" }
  | { kind: "updated"; stores: AuthProfileStore[] };

export type AuthProfileRemovalScope = {
  readonly agentDir?: string;
  readonly databasePath: string;
  readonly profileIds: readonly string[];
};

async function prepareAuthProfileRemovalPeers(
  targets: readonly AuthProfileRemovalTarget[],
  cfg: OpenClawConfig,
): Promise<OAuthRefreshGenerationPeer[]> {
  const peers = new Map<string, OAuthRefreshGenerationPeer>();
  for (const target of targets) {
    for (const [profileId, credential] of target.expectedProfiles) {
      if (credential?.type !== "oauth") {
        continue;
      }
      for (const peer of await listOAuthRefreshGenerationPeers({
        cfg,
        ownerDatabasePath: target.databasePath,
        profileId,
        generation: credential,
      })) {
        if (
          !targets.some(
            (owner) =>
              owner.databasePath === peer.candidate.databasePath && owner.profileIds.has(profileId),
          )
        ) {
          peers.set(`${peer.candidate.databasePath}\0${profileId}`, peer);
        }
      }
    }
  }
  return [...peers.values()];
}

async function readRemovalProfileState(
  targets: readonly AuthProfileRemovalTarget[],
  peers: readonly OAuthRefreshGenerationPeer[],
  current = false,
): Promise<{
  profiles: ReadonlyMap<string, AuthProfileCredential>;
  scopes: AuthProfileRemovalScope[];
}> {
  const profiles = new Map<string, AuthProfileCredential>();
  const scopes = new Map<
    string,
    { agentDir?: string; databasePath: string; profileIds: string[] }
  >();
  const add = (
    owner: { agentDir?: string; databasePath: string },
    profileId: string,
    credential: AuthProfileCredential | undefined,
  ) => {
    if (!credential) {
      return;
    }
    profiles.set(profileId, credential);
    let scope = scopes.get(owner.databasePath);
    if (!scope) {
      scope = { agentDir: owner.agentDir, databasePath: owner.databasePath, profileIds: [] };
      scopes.set(owner.databasePath, scope);
    }
    if (!scope.profileIds.includes(profileId)) {
      scope.profileIds.push(profileId);
    }
  };
  for (const target of targets) {
    const store = current ? await loadRemovalStore(target.agentDir) : undefined;
    for (const profileId of target.profileIds) {
      add(
        target,
        profileId,
        current ? store?.profiles[profileId] : target.expectedProfiles.get(profileId),
      );
    }
  }
  for (const peer of peers) {
    const credential = current
      ? (await loadCandidateAuthProfileStoreAsync(peer.candidate))?.profiles[peer.profileId]
      : peer.credential;
    add(peer.candidate, peer.profileId, credential);
  }
  return { profiles, scopes: [...scopes.values()] };
}

async function removeAuthProfileTargetsWithLocks(
  targets: readonly AuthProfileRemovalTarget[],
  cfg: OpenClawConfig,
): Promise<AuthProfileRemovalResult> {
  const lockKeys: OAuthProfileLockKey[] = targets.flatMap((target) =>
    [...target.expectedProfiles].flatMap(([profileId, credential]) =>
      credential?.type === "oauth" ? [{ profileId, provider: credential.provider }] : [],
    ),
  );
  const credentials = new Set<string>();
  for (const target of targets) {
    for (const credential of target.expectedProfiles.values()) {
      if (!credential) {
        continue;
      }
      const values =
        credential.type === "api_key"
          ? [credential.key]
          : credential.type === "token"
            ? [credential.token]
            : [credential.access, credential.refresh];
      for (const value of values) {
        if (value) {
          credentials.add(value);
        }
      }
    }
  }
  const catalogStores = credentials.size > 0 ? await listCandidateAuthProfileStores({ cfg }) : [];
  return await withOAuthProfileLocks(lockKeys, async () => {
    const restoreRemovedStores: Array<() => Promise<void>> = [];
    const stores: AuthProfileStore[] = [];
    let result: AuthProfileRemovalResult = { kind: "updated", stores };
    let removalFailure: { error: unknown } | undefined;
    try {
      await removeOAuthRefreshGenerationPeers(await prepareAuthProfileRemovalPeers(targets, cfg));

      for (const target of targets) {
        let stale = false;
        let updated: AuthProfileStore;
        await runAuthProfileStoreUpdate({
          agentDir: target.agentDir,
          envOnly: false,
          options: { env: getScopedAuthProfileEnv() },
          update(prepared) {
            const store = applyScopedAuthReadThrough(prepared.store);
            updated = store;
            if (!authProfileRemovalTargetMatches(target, store)) {
              stale = true;
              return { save: false };
            }
            if (!removeProfileReferences(store, target.profileIds, target.provider)) {
              return { save: false };
            }
            return {
              save: true,
              store,
              captureCompensation: true,
              externalProfiles: [],
              scopedSharedStore: getScopedSharedAuthStore(),
            };
          },
          async publish(committed, owner, assertCurrent, nativeCommits, committedIsCurrent) {
            if (!committed) {
              return;
            }
            const compensation = committed.compensation;
            if (compensation) {
              restoreRemovedStores.push(() =>
                runAuthProfileStoreUpdate({
                  agentDir: target.agentDir,
                  envOnly: false,
                  options: { env: owner.env },
                  update(_prepared, currentOwner) {
                    if (currentOwner.databasePath !== owner.databasePath) {
                      throw new Error("auth profile rollback belongs to another database");
                    }
                    return { save: true, restore: compensation };
                  },
                  publish: createAuthProfileStoreUpdatePublisher(),
                }),
              );
            }
            updated = committed.store;
            await publishAuthProfileStoreUpdate(
              owner,
              committed,
              assertCurrent,
              nativeCommits,
              committedIsCurrent,
            );
          },
        });
        if (stale) {
          result = { kind: "retry" };
          break;
        }
        stores.push(updated!);
      }
    } catch (error) {
      if (isSqliteLockError(error)) {
        result = { kind: "contention" };
      } else {
        removalFailure = { error };
      }
    }
    try {
      await removePersistedPluginModelCatalogCredentials({
        candidates: catalogStores,
        credentials,
      });
    } catch (error) {
      const failures: unknown[] = removalFailure ? [removalFailure.error, error] : [error];
      for (let index = restoreRemovedStores.length - 1; index >= 0; index -= 1) {
        try {
          await restoreRemovedStores[index]?.();
        } catch (restoreError) {
          failures.push(restoreError);
        }
      }
      const restored = (
        await Promise.all(
          targets.map(async (target) =>
            authProfileRemovalTargetMatches(target, await loadRemovalStore(target.agentDir)),
          ),
        )
      ).every(Boolean);
      throw new AggregateError(
        failures,
        restored
          ? "Catalog cleanup failed; saved credentials were restored. Rerun the same `openclaw models auth logout` command to finish removing cached copies."
          : "Catalog cleanup failed and concurrent auth changes prevented full restoration. Inspect the current auth profiles before retrying logout.",
        { cause: error },
      );
    }
    if (removalFailure) {
      throw removalFailure.error;
    }
    return result;
  });
}

export async function removeAuthProfilesAcrossOwnerStores(params: {
  cfg?: OpenClawConfig;
  provider?: string;
  agentDir?: string;
  profileIds: readonly string[];
  beforeRemove?: (
    profileIds: readonly string[],
    scopes: readonly AuthProfileRemovalScope[],
  ) => Promise<void>;
  onIncomplete?: (
    survivingProfiles: ReadonlyMap<string, AuthProfileCredential>,
    scopes: readonly AuthProfileRemovalScope[],
  ) => Promise<void>;
}): Promise<boolean> {
  const profileIds = new Set(params.profileIds);
  if ([...profileIds].some(isUserModelAuthProfileId)) {
    throw new Error(
      "Personal model accounts are managed in Settings → Profile → Connected accounts. Clearing a default keeps the credential; revoke access with the provider instead of removing a shared auth profile.",
    );
  }
  await prepareSharedAuthStoreOwnership(getScopedAuthProfileEnv());
  for (let attempt = 0; attempt < OAUTH_REMOVAL_MAX_ATTEMPTS; attempt += 1) {
    const owners =
      params.provider === undefined ? [params.agentDir] : providerAuthStoreOwners(params.agentDir);
    const profilesByOwner = new Map(
      owners.map((owner) => [
        isSharedMainAuthProfileAgentDir(owner) ? undefined : owner,
        new Set(profileIds),
      ]),
    );
    for (const profileId of profileIds) {
      const ownerAgentDir = await resolvePersistedAuthProfileOwnerAgentDirAsync({
        agentDir: params.agentDir,
        profileId,
      });
      const ownerProfiles = profilesByOwner.get(ownerAgentDir) ?? new Set<string>();
      ownerProfiles.add(profileId);
      profilesByOwner.set(ownerAgentDir, ownerProfiles);
    }
    const targets = await Promise.all(
      [...profilesByOwner].map(([agentDir, ownerProfileIds]) =>
        createAuthProfileRemovalTarget({
          agentDir,
          ...(params.provider !== undefined
            ? { provider: params.provider }
            : { profileIds: ownerProfileIds }),
        }),
      ),
    );
    const peers =
      params.beforeRemove || params.onIncomplete
        ? await prepareAuthProfileRemovalPeers(targets, params.cfg ?? {})
        : [];
    const reconcileSurvivors = async (onlyIfPresent = false) => {
      if (!params.onIncomplete) {
        return;
      }
      const surviving = await readRemovalProfileState(targets, peers, true);
      if (!onlyIfPresent || surviving.profiles.size > 0) {
        await params.onIncomplete(surviving.profiles, surviving.scopes);
      }
    };
    let result: AuthProfileRemovalResult;
    try {
      await params.beforeRemove?.(
        [...new Set(targets.flatMap((target) => [...target.profileIds]))],
        (await readRemovalProfileState(targets, peers)).scopes,
      );
      result = await removeAuthProfileTargetsWithLocks(targets, params.cfg ?? {});
    } catch (error) {
      await reconcileSurvivors();
      throw error;
    }
    if (result.kind === "updated") {
      await reconcileSurvivors(true);
      return true;
    }
    if (result.kind === "contention" || params.beforeRemove) {
      await reconcileSurvivors();
      return false;
    }
  }
  return false;
}

export async function clearLastGoodProfileWithLock(params: {
  provider: string;
  profileId: string;
  agentDir?: string;
}): Promise<AuthProfileStore | null> {
  const providerKey = resolveProviderIdForAuth(params.provider);
  return await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    profileId: params.profileId,
    updater: (store) => {
      const matches = listProviderAuthStateEntries(store.lastGood, providerKey);
      if (!matches.some(([, profileId]) => profileId === params.profileId)) {
        return false;
      }
      store.lastGood = replaceProviderAuthState(store.lastGood, providerKey);
      return true;
    },
  });
}

export async function markAuthProfileSuccess(params: {
  store: AuthProfileStore;
  provider: string;
  profileId: string;
  modelId?: string;
  agentDir?: string;
}): Promise<void> {
  const { store, provider, profileId, agentDir } = params;
  const providerKey = resolveProviderIdForAuth(provider);
  const profile = structuredClone(store.profiles[profileId]);
  if (
    !profile ||
    profile.setup?.replacement ||
    resolveProviderIdForAuth(profile.provider) !== providerKey
  ) {
    return;
  }
  const updated = await runAuthProfileUsage(async () => {
    const reduction = {
      kind: "success" as const,
      expectedProfile: profile,
      lastUsed: Date.now(),
      modelId: params.modelId,
    };
    if (isUserModelAuthProfileId(profileId)) {
      return preparePersonalAuthProfileUsage(store, profileId).record(reduction);
    }
    return withAuthProfileUsage(store, profileId, agentDir, (usage) =>
      usage.record(reduction, providerKey),
    );
  });
  if (updated === null) {
    logDroppedAuthProfileBookkeeping("success", profileId);
  }
}
