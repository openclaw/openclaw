import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readAgentDatabaseReadAdmissionRefusal } from "../../state/agent-database-admission.js";
import { isSameOpenClawAgentDatabasePath } from "../../state/openclaw-agent-db.paths.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { cloneAuthProfileStore } from "./clone.js";
import { reportCommittedInlineAuthFailure } from "./constants.js";
import { observeCachedCanonicalAuthProfileCredentials } from "./credential-observation.js";
import { assertAuthProfileMigrationStateAtDatabasePath } from "./legacy-source-diagnostic.js";
import { resolveRuntimeStoreKey } from "./mutation-lineage.js";
import { resolveOAuthRenewal, type OAuthRenewal } from "./oauth-shared.js";
import {
  getPreparedSharedAuthStoreOwnership,
  getSharedAuthStoreOwnershipAtPath,
} from "./path-resolve.js";
import { buildPersistedAuthProfileSecretsStore, mergeAuthProfileStores } from "./persisted.js";
import {
  captureRuntimeAuthProfileLegacyCandidates,
  cloneRuntimeAuthProfileLegacyCandidates,
  cloneRuntimeAuthSharedOwner,
  runtimeAuthProfileSnapshotSharesOwner,
  runtimeAuthSharedOwnerRebound,
  replaceRuntimeAuthProfileStoreCredentials,
  updateRuntimeAuthProfileStoreInheritedCredentials,
  type OwnedRuntimeAuthProfileStoreSnapshotEntry,
  type RuntimeAuthProfileLegacyCandidates,
  type RuntimeAuthSharedOwner,
} from "./runtime-snapshot-owner.js";
import type { FreshSharedAuthStoreHandoff } from "./shared-store-bootstrap.js";
import { resolveAuthProfileDatabaseOwnerId } from "./sqlite.js";
import type { AuthProfileStore, AuthProfileStoreOwner, RuntimeAuthProfileStore } from "./types.js";

export type OwnedRuntimeSnapshot = {
  store: RuntimeAuthProfileStore;
  owner: RuntimeAuthSharedOwner;
  legacyCandidates?: RuntimeAuthProfileLegacyCandidates;
};

export type SharedAuthProfileStoreMutation = {
  credentialsChanged: boolean;
  profileSetChanged?: boolean;
  stateChanged: boolean;
  selectionChanged?: boolean;
  oauthRenewal?: OAuthRenewal;
  profileIds: Iterable<string>;
};

export function prepareRuntimeAuthProfileSharedOwnerHandoff(
  entries: OwnedRuntimeAuthProfileStoreSnapshotEntry[],
  { previousSharedDatabasePath, sharedDatabasePath, env }: FreshSharedAuthStoreHandoff,
): OwnedRuntimeAuthProfileStoreSnapshotEntry[] | undefined {
  let rebound = false;
  for (const entry of entries) {
    if (
      (entry.owner.kind === "resolved" && entry.owner.location !== "legacy-main") ||
      !runtimeAuthProfileSnapshotSharesOwner(entry.owner, {
        sharedDatabasePath: previousSharedDatabasePath,
        location: "legacy-main",
      })
    ) {
      continue;
    }
    rebound = true;
    entry.owner = { kind: "resolved", sharedDatabasePath, location: "state-db" };
    entry.legacyCandidates = captureRuntimeAuthProfileLegacyCandidates(entry.agentDir, env);
  }
  return rebound ? entries : undefined;
}

export function sharedMutationAffectsSnapshot(
  mutation?: SharedAuthProfileStoreMutation,
): (store: RuntimeAuthProfileStore) => boolean {
  if (!mutation || mutation.stateChanged) {
    return () => true;
  }
  if (!mutation.credentialsChanged && !mutation.profileSetChanged) {
    return () => false;
  }
  const changedProfileIds = [...mutation.profileIds];
  return (store) => {
    if (
      store.runtimeHasLocalOAuthProfiles !== false ||
      !store.runtimeLocalProfileIds ||
      changedProfileIds.length === 0
    ) {
      return true;
    }
    const localIds = new Set(store.runtimeLocalProfileIds);
    return changedProfileIds.some((id) => !localIds.has(id));
  };
}

function cloneOwnedRuntimeAuthProfileStoreSnapshot(
  databasePath: string,
  entry: OwnedRuntimeSnapshot,
): OwnedRuntimeAuthProfileStoreSnapshotEntry {
  return {
    databasePath,
    agentDir: path.dirname(databasePath),
    store: cloneAuthProfileStore(entry.store),
    owner: cloneRuntimeAuthSharedOwner(entry.owner),
    legacyCandidates: cloneRuntimeAuthProfileLegacyCandidates(entry.legacyCandidates),
  };
}

export function createRuntimeAuthProfileSnapshotSelection(
  snapshots: ReadonlyMap<string, OwnedRuntimeSnapshot>,
  invalidate: (databasePath: string, agentDir?: string) => unknown,
) {
  function listRuntimeAuthProfileStoreSnapshotTargetsForSharedOwner(
    owner: AuthProfileStoreOwner,
    mutation?: SharedAuthProfileStoreMutation,
  ): Array<{ databasePath: string; agentDir: string }> {
    const affected = sharedMutationAffectsSnapshot(mutation);
    return Array.from(snapshots)
      .filter(
        ([databasePath, entry]) =>
          databasePath !== owner.sharedDatabasePath &&
          runtimeAuthProfileSnapshotSharesOwner(entry.owner, owner) &&
          affected(entry.store),
      )
      .map(([databasePath]) => ({
        databasePath,
        agentDir: path.dirname(databasePath),
      }));
  }
  function createPreparedRuntimeAuthProfileUsageReader(
    agentDir: string,
    inheritedAuthDir?: string,
  ): (store: AuthProfileStore) => AuthProfileStore {
    const requestedKey = resolveRuntimeStoreKey(agentDir);
    const requestedOwner = snapshots.get(requestedKey)?.owner;
    const inheritedKey = inheritedAuthDir
      ? resolveRuntimeStoreKey(inheritedAuthDir)
      : requestedOwner?.kind === "resolved"
        ? requestedOwner.sharedDatabasePath
        : requestedKey;
    const owners = [...new Set([inheritedKey, requestedKey])].flatMap((key) => {
      const entry = snapshots.get(key);
      return entry ? [{ key, owner: entry.owner }] : [];
    });
    return (store) => {
      const current = new Map<string, RuntimeAuthProfileStore>();
      for (const { key, owner } of owners) {
        const entry = snapshots.get(key);
        if (!entry || runtimeAuthSharedOwnerRebound(owner, entry.owner)) {
          return store;
        }
        current.set(key, entry.store);
      }
      const inherited = current.get(inheritedKey);
      const requested = current.get(requestedKey);
      const published =
        inherited && requested && inheritedKey !== requestedKey
          ? mergeAuthProfileStores(inherited, requested, {
              preserveBaseRuntimeExternalProfiles: true,
            })
          : (requested ?? inherited);
      if (!published) {
        return store;
      }
      const workerProfiles = buildPersistedAuthProfileSecretsStore(store).profiles;
      const publishedProfiles = buildPersistedAuthProfileSecretsStore(published).profiles;
      let usageStats: AuthProfileStore["usageStats"];
      const profileIds = new Set([
        ...Object.keys(workerProfiles),
        ...Object.keys(store.usageStats ?? {}).filter((id) => id.startsWith("inline-api-key:")),
        ...Object.keys(published.usageStats ?? {}).filter((id) => id.startsWith("inline-api-key:")),
      ]);
      for (const profileId of profileIds) {
        const worker = workerProfiles[profileId];
        const latest = publishedProfiles[profileId];
        if (
          !isDeepStrictEqual(worker, latest) &&
          !(
            worker &&
            latest &&
            resolveOAuthRenewal({ [profileId]: worker }, { [profileId]: latest })
          )
        ) {
          continue;
        }
        const usageOwner =
          published.profiles[profileId] === requested?.profiles[profileId] ? requested : inherited;
        const usage = profileId.startsWith("inline-api-key:")
          ? published.usageStats?.[profileId]
          : usageOwner?.usageStats?.[profileId];
        if (isDeepStrictEqual(store.usageStats?.[profileId], usage)) {
          continue;
        }
        usageStats ??= { ...store.usageStats };
        if (usage === undefined) {
          delete usageStats[profileId];
        } else {
          usageStats[profileId] = usage;
        }
      }
      return usageStats
        ? {
            ...store,
            usageStats: cloneAuthProfileStore({ version: store.version, profiles: {}, usageStats })
              .usageStats,
          }
        : store;
    };
  }

  function getRuntimeAuthProfileStoreSnapshotCore(
    agentDir?: string,
  ): RuntimeAuthProfileStore | undefined {
    if (!agentDir && !getPreparedSharedAuthStoreOwnership(process.env)) {
      return undefined;
    }
    return getRuntimeAuthProfileStoreSnapshotAtDatabasePath(resolveRuntimeStoreKey(agentDir));
  }

  function getRuntimeAuthProfileStoreSnapshotAtDatabasePath(
    databasePath: string,
  ): RuntimeAuthProfileStore | undefined {
    const store = snapshots.get(databasePath)?.store;
    if (store) {
      observeCachedCanonicalAuthProfileCredentials(store.profiles);
    }
    return store ? cloneAuthProfileStore(store) : undefined;
  }

  function getPreparedRuntimeAuthProfileStoreSnapshotCore(
    agentDir?: string,
    inheritedAuthDir?: string,
    env?: NodeJS.ProcessEnv,
  ): RuntimeAuthProfileStore | undefined {
    if (
      (!agentDir || !inheritedAuthDir) &&
      !getPreparedSharedAuthStoreOwnership(env ?? process.env)
    ) {
      return undefined;
    }
    return readPreparedSnapshot(
      resolveRuntimeStoreKey(inheritedAuthDir, env),
      resolveRuntimeStoreKey(agentDir, env),
      agentDir ? resolveAuthProfileDatabaseOwnerId(agentDir) : undefined,
      env,
    );
  }

  function prepareRuntimeAuthProfileStoreSnapshotReader(
    agentDir: string,
    resolveInheritedAuthDir: () => string | undefined,
    env: NodeJS.ProcessEnv,
  ): () => RuntimeAuthProfileStore | undefined {
    const stateKey = resolveOpenClawStateSqlitePath(env);
    const ownershipKey = path.resolve(stateKey);
    const requestedKey = resolveRuntimeStoreKey(agentDir, env);
    const agentId = resolveAuthProfileDatabaseOwnerId(agentDir);
    const legacyKey = () => resolveRuntimeStoreKey(resolveInheritedAuthDir(), env);
    let inheritedKey =
      getSharedAuthStoreOwnershipAtPath(ownershipKey)?.location === "legacy-main"
        ? legacyKey()
        : undefined;
    return () => {
      const ownership = getSharedAuthStoreOwnershipAtPath(ownershipKey);
      if (!ownership) {
        return undefined;
      }
      return readPreparedSnapshot(
        ownership.location === "legacy-main" ? (inheritedKey ??= legacyKey()) : stateKey,
        requestedKey,
        agentId,
        env,
      );
    };
  }

  function readPreparedSnapshot(
    inheritedKey: string,
    requestedKey: string,
    agentId: string | undefined,
    env?: NodeJS.ProcessEnv,
  ): RuntimeAuthProfileStore | undefined {
    if (agentId !== undefined) {
      const refusal = readAgentDatabaseReadAdmissionRefusal(agentId, { env });
      if (
        refusal?.paths.some((pathname) => isSameOpenClawAgentDatabasePath(pathname, requestedKey))
      ) {
        return undefined;
      }
    }
    const inherited = getRuntimeAuthProfileStoreSnapshotAtDatabasePath(inheritedKey);
    if (requestedKey === inheritedKey) {
      return inherited;
    }
    const requested = getRuntimeAuthProfileStoreSnapshotAtDatabasePath(requestedKey);
    if (agentId !== undefined && inherited && requested) {
      return mergeAuthProfileStores(inherited, requested, {
        preserveBaseRuntimeExternalProfiles: true,
      });
    }
    if (agentId !== undefined && !requested && inherited) {
      return { ...inherited, runtimeLocalOrderProviderIds: [] };
    }
    return requested ?? inherited;
  }

  function hasRuntimeAuthProfileStoreSource(agentDir?: string, env?: NodeJS.ProcessEnv): boolean {
    const store = snapshots.get(resolveRuntimeStoreKey(agentDir, env))?.store;
    return Boolean(store && Object.keys(store.profiles).length > 0);
  }

  function hasAnyRuntimeAuthProfileStoreSource(agentDir?: string): boolean {
    return (
      hasRuntimeAuthProfileStoreSource(agentDir) ||
      (Boolean(agentDir) && hasRuntimeAuthProfileStoreSource())
    );
  }

  return {
    invalidateRuntimeAuthProfileStoreSnapshotsForOwner: (
      owner: AuthProfileStoreOwner,
      isCurrent?: (databasePath: string) => boolean,
    ) => {
      const targets = [
        {
          databasePath: owner.databasePath,
          agentDir:
            owner.databasePath === owner.sharedDatabasePath
              ? undefined
              : path.dirname(owner.databasePath),
        },
        ...(owner.databasePath === owner.sharedDatabasePath
          ? listRuntimeAuthProfileStoreSnapshotTargetsForSharedOwner(owner)
          : []),
      ];
      for (const target of targets) {
        try {
          if (isCurrent && !isCurrent(target.databasePath)) {
            continue;
          }
          const entry = snapshots.get(target.databasePath);
          if (!entry || runtimeAuthProfileSnapshotSharesOwner(entry.owner, owner)) {
            invalidate(target.databasePath, target.agentDir);
          }
        } catch (error) {
          reportCommittedInlineAuthFailure("Auth snapshot invalidation observer failed", error);
        }
      }
    },
    createPreparedRuntimeAuthProfileUsageReader,
    getRuntimeAuthProfileStoreSnapshotCore,
    getRuntimeAuthProfileStoreSnapshotAtDatabasePath,
    getPreparedRuntimeAuthProfileStoreSnapshotCore,
    prepareRuntimeAuthProfileStoreSnapshotReader,
    hasRuntimeAuthProfileStoreSource,
    hasAnyRuntimeAuthProfileStoreSource,
    getOwnedRuntimeAuthProfileStoreSnapshotAtDatabasePath: (databasePath: string) => {
      const entry = snapshots.get(databasePath);
      if (entry) {
        observeCachedCanonicalAuthProfileCredentials(entry.store.profiles);
      }
      return entry && cloneOwnedRuntimeAuthProfileStoreSnapshot(databasePath, entry);
    },
    listOwnedRuntimeAuthProfileStoreSnapshots: () =>
      Array.from(snapshots, ([databasePath, entry]) =>
        cloneOwnedRuntimeAuthProfileStoreSnapshot(databasePath, entry),
      ),
    listRuntimeAuthProfileStoreSnapshotsForSharedOwner: (
      owner: AuthProfileStoreOwner,
      mutation?: SharedAuthProfileStoreMutation,
    ) =>
      listRuntimeAuthProfileStoreSnapshotTargetsForSharedOwner(owner, mutation).map(
        ({ databasePath }) =>
          cloneOwnedRuntimeAuthProfileStoreSnapshot(databasePath, snapshots.get(databasePath)!),
      ),
  };
}

export function prepareRuntimeAuthProfileSharedCredentialSnapshots(
  snapshots: ReadonlyMap<string, OwnedRuntimeSnapshot>,
  owner: AuthProfileStoreOwner,
  committed: AuthProfileStore,
  mutation: SharedAuthProfileStoreMutation,
) {
  const profileIds = [...mutation.profileIds];
  const prepared = new Map<string, OwnedRuntimeSnapshot>();
  const deferred: OwnedRuntimeAuthProfileStoreSnapshotEntry[] = [];
  const affected = sharedMutationAffectsSnapshot({ ...mutation, profileIds });
  for (const [key, entry] of snapshots) {
    if (
      !runtimeAuthProfileSnapshotSharesOwner(entry.owner, owner) ||
      (key !== owner.databasePath && !affected(entry.store))
    ) {
      continue;
    }
    let store: RuntimeAuthProfileStore | undefined;
    try {
      assertAuthProfileMigrationStateAtDatabasePath(key);
      assertAuthProfileMigrationStateAtDatabasePath(owner.sharedDatabasePath);
      store =
        key === owner.databasePath
          ? replaceRuntimeAuthProfileStoreCredentials(entry.store, committed, profileIds)
          : updateRuntimeAuthProfileStoreInheritedCredentials(entry.store, committed, {
              ...mutation,
              profileIds,
            });
    } catch {}
    if (store) {
      prepared.set(key, { ...entry, store });
    } else {
      deferred.push(cloneOwnedRuntimeAuthProfileStoreSnapshot(key, entry));
    }
  }
  return { prepared, deferred };
}
