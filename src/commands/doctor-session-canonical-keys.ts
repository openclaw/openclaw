import {
  claimsMatch,
  readComparisonClaim,
} from "../config/sessions/legacy-main-session-migration-claims.js";
import type { LegacyMainSessionMigrationResult } from "../config/sessions/legacy-main-session-migration.contract.js";
import {
  applySessionEntryLifecycleMutation,
  copySessionOwnedStateForCanonicalRepair,
  ensureTranscriptGenerationsForCanonicalRepair,
  listSessionGenerationIdsForCanonicalRepair,
  loadCanonicalSessionRepairEntries,
  loadTranscriptEvents,
  rehomeSessionDeliveryReferencesForCanonicalRepair,
  rehomeSessionDeliveryReferencesForCanonicalRepairBatch,
  type SessionEntryLifecycleRemoval,
} from "../config/sessions/session-accessor.js";
import { writeTranscriptArchive } from "../config/sessions/session-accessor.sqlite-archive-artifact.js";
import { readSqliteSessionGenerationWindows } from "../config/sessions/session-accessor.sqlite-generation-copy.js";
import {
  copySessionNodeArtifactsForRepair,
  deleteSessionMembersForRepair,
  readSessionNodeArtifactFingerprint,
} from "../config/sessions/session-accessor.sqlite-node-artifacts.js";
import { replaceSessionOwnerInTransaction } from "../config/sessions/session-accessor.sqlite-owner.js";
import {
  readSessionInputArtifactRows,
  UnreadableInputCompletionError,
} from "../config/sessions/session-accessor.sqlite-pending-inputs-repair.js";
import {
  collectSessionStateIdsForEntry,
  readSessionGenerationIdsForKeys,
} from "../config/sessions/session-accessor.sqlite-references.js";
import { resolveSqliteTranscriptArchiveDirectory } from "../config/sessions/session-accessor.sqlite-scope.js";
import {
  readStoredCanonicalSessionMainKey,
  setCanonicalSqliteSessionMainKey,
} from "../config/sessions/session-canonical-key.js";
import { preserveCreationStamp } from "../config/sessions/session-entry-provenance.js";
import { withSessionTranscriptHydrationCaller } from "../config/sessions/session-transcript-hydration-caller.js";
import { resolveAllAgentSessionStoreTargetsSync } from "../config/sessions/targets.js";
import { serializeJsonlLines } from "../config/sessions/transcript-jsonl.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "../infra/kysely-sync.js";
import {
  projectExistingAgentDatabaseTargets,
  resolveTargetSqliteOptions,
} from "../infra/session-sqlite-migration-readers.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import { groupPluginRecords as groupRecords } from "../plugins/record-groups.js";
import { normalizeMainKey } from "../routing/session-key.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import {
  openOpenClawAgentDatabase,
  type OpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import {
  createOpenClawAgentDatabasePathMatcher,
  isSameOpenClawAgentDatabasePath,
} from "../state/openclaw-agent-db.paths.js";
import { withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync } from "../state/openclaw-state-db-readonly.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB as StateDatabase } from "../state/openclaw-state-db.generated.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import {
  CANONICAL_SESSION_REPAIR_BATCH_GROUP_LIMIT,
  collectCanonicalSessionRepairPlan,
  recoveryKeyPattern,
  type CanonicalPlacementKey,
  resolveCanonicalSessionDestination,
  type CanonicalSessionCandidate,
  type CanonicalSessionCandidateFact,
} from "./doctor-session-canonical-candidates.js";

function createCanonicalRepairRemoval(
  candidate: CanonicalSessionCandidate,
  params: {
    archiveRemovedTranscript: boolean;
    deleteOwnedWindows: boolean;
    deliveryCleanupKeys?: readonly string[];
  },
): SessionEntryLifecycleRemoval {
  const removal = {
    archiveRemovedTranscript: params.archiveRemovedTranscript,
    deleteOwnedWindows: params.deleteOwnedWindows,
    ...(params.deliveryCleanupKeys ? { deliveryCleanupKeys: params.deliveryCleanupKeys } : {}),
    exactStoredKey: true,
    expectedEntry: candidate.expectedEntry,
    sessionKey: candidate.sessionKey,
  } satisfies SessionEntryLifecycleRemoval;
  return candidate.rawEntryJson === undefined
    ? removal
    : Object.assign(removal, {
        expectedRawEntryJson: candidate.rawEntryJson,
        expectedSnapshotRevision: candidate.rawSnapshotRevision,
      });
}

export type CanonicalSessionKeyRepairReport = {
  deferredRecoveryGroups?: number;
  archivedTranscriptDirectories: string[];
  localPlacementKeys: number;
  foundGroups: number;
  repairBatches: number;
  removedRows: number;
  repairedGroups: number;
  scannedStores: number;
};

function hydrateCanonicalSessionCandidate(
  fact: CanonicalSessionCandidateFact,
  loaded: ReturnType<typeof loadCanonicalSessionRepairEntries>[number],
): CanonicalSessionCandidate {
  const entry = { ...loaded.entry };
  if (fact.normalizedParentSessionKey) {
    entry.parentSessionKey = fact.normalizedParentSessionKey;
  } else {
    delete entry.parentSessionKey;
  }
  if (fact.normalizedSpawnedBy) {
    entry.spawnedBy = fact.normalizedSpawnedBy;
  } else {
    delete entry.spawnedBy;
  }
  if (entry.forkSource && fact.normalizedForkSourceSessionKey) {
    entry.forkSource = {
      ...entry.forkSource,
      sessionKey: fact.normalizedForkSourceSessionKey,
    };
  } else if (entry.forkSource?.sessionKey !== undefined) {
    const { sessionKey: _invalidSessionKey, ...forkProvenance } = entry.forkSource;
    entry.forkSource = forkProvenance as typeof entry.forkSource;
  }
  const candidate = {
    agentId: fact.agentId,
    canonicalKey: fact.canonicalKey,
    entry,
    expectedEntry: loaded.entry,
    ownerEvidenceOnly: fact.ownerEvidenceOnly,
    sessionKey: fact.sessionKey,
    sqlitePath: fact.sqlitePath,
    storePath: fact.storePath,
  };
  return loaded.rawEntryJson !== undefined
    ? {
        ...candidate,
        rawEntryJson: loaded.rawEntryJson,
        rawSnapshotRevision: loaded.rawSnapshotRevision,
      }
    : candidate;
}

function hydrateCanonicalSessionCandidates(
  facts: readonly CanonicalSessionCandidateFact[],
  env: NodeJS.ProcessEnv,
): CanonicalSessionCandidate[] {
  const loaded = new Map<
    CanonicalSessionCandidateFact,
    ReturnType<typeof loadCanonicalSessionRepairEntries>[number]
  >();
  const byStore = groupRecords(facts, (fact) => `${fact.agentId}\0${fact.storePath}`);
  for (const group of byStore.values()) {
    const first = group[0]!;
    const entries = loadCanonicalSessionRepairEntries(
      { agentId: first.agentId, storePath: first.storePath, env },
      group.map((fact) => fact.inventoryFact),
    );
    group.forEach((fact, index) => loaded.set(fact, entries[index]!));
  }
  return facts.map((fact) => hydrateCanonicalSessionCandidate(fact, loaded.get(fact)!));
}

function mergeCanonicalSessionEntryCandidates(
  candidates: readonly CanonicalSessionCandidate[],
  destinationPath: string,
): { entry: SessionEntry; winner: CanonicalSessionCandidate } | undefined {
  let winner: CanonicalSessionCandidate | undefined;
  let preferred = false;
  for (const candidate of candidates) {
    const incomingUpdatedAt =
      typeof candidate.entry.updatedAt === "number" && Number.isFinite(candidate.entry.updatedAt)
        ? candidate.entry.updatedAt
        : 0;
    const selectedUpdatedAt =
      typeof winner?.entry.updatedAt === "number" && Number.isFinite(winner.entry.updatedAt)
        ? winner.entry.updatedAt
        : 0;
    const incomingPreferred =
      isSameOpenClawAgentDatabasePath(candidate.sqlitePath, destinationPath) &&
      candidate.sessionKey === candidate.canonicalKey;
    if (
      !winner ||
      incomingUpdatedAt > selectedUpdatedAt ||
      (incomingUpdatedAt === selectedUpdatedAt &&
        (incomingPreferred
          ? !preferred
          : !preferred &&
            Buffer.compare(
              Buffer.from(JSON.stringify(candidate.entry), "utf8"),
              Buffer.from(JSON.stringify(winner.entry), "utf8"),
            ) > 0))
    ) {
      winner = candidate;
      preferred = incomingPreferred;
    }
  }
  return winner ? { entry: winner.entry, winner } : undefined;
}

function selectCanonicalSessionCandidate(
  candidates: readonly CanonicalSessionCandidate[],
  params: { cfg: OpenClawConfig; env: NodeJS.ProcessEnv },
) {
  const first = candidates[0];
  if (!first) {
    return undefined;
  }
  const destination = resolveCanonicalSessionDestination({
    canonicalKey: first.canonicalKey,
    cfg: params.cfg,
    env: params.env,
    sourceAgentId: first.agentId,
  });
  const rankedCandidates = candidates.toSorted((left, right) =>
    Buffer.compare(
      Buffer.from(`${left.sqlitePath}\0${left.sessionKey}`, "utf8"),
      Buffer.from(`${right.sqlitePath}\0${right.sessionKey}`, "utf8"),
    ),
  );
  const metadataCandidates = rankedCandidates.filter((candidate) => !candidate.ownerEvidenceOnly);
  const selected = mergeCanonicalSessionEntryCandidates(
    metadataCandidates.length > 0 ? metadataCandidates : rankedCandidates,
    destination.sqlitePath,
  );
  if (!selected) {
    return undefined;
  }
  const requiredCandidates = rankedCandidates.filter(({ entry }) => entry.sandbox === "required");
  const authoritativeStamp =
    requiredCandidates.find(
      (candidate) =>
        isSameOpenClawAgentDatabasePath(candidate.sqlitePath, destination.sqlitePath) &&
        candidate.sessionKey === candidate.canonicalKey,
    )?.entry ??
    mergeCanonicalSessionEntryCandidates(requiredCandidates, destination.sqlitePath)?.entry;
  return {
    ...selected,
    entry: preserveCreationStamp(selected.entry, authoritativeStamp),
    destination,
  };
}

type SingleDatabaseCanonicalRepairGroup = {
  candidates: readonly CanonicalSessionCandidate[];
  selected: NonNullable<ReturnType<typeof selectCanonicalSessionCandidate>>;
};

function resolveSingleDatabaseCanonicalRepairGroup(
  candidates: readonly CanonicalSessionCandidate[],
  params: { cfg: OpenClawConfig; env: NodeJS.ProcessEnv },
): SingleDatabaseCanonicalRepairGroup | undefined {
  const selected = selectCanonicalSessionCandidate(candidates, params);
  if (
    !selected ||
    candidates.some(
      (candidate) =>
        !isSameOpenClawAgentDatabasePath(candidate.sqlitePath, selected.destination.sqlitePath),
    )
  ) {
    return undefined;
  }
  return { candidates, selected };
}

function createCanonicalDestinationRemovals(
  candidates: readonly CanonicalSessionCandidate[],
  selected: NonNullable<ReturnType<typeof selectCanonicalSessionCandidate>>,
): SessionEntryLifecycleRemoval[] {
  const relatedSessionIds = new Set(
    [selected.entry.sessionId, selected.entry.previousSessionId].filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    ),
  );
  return candidates
    .filter(
      (candidate) =>
        candidate.sessionKey !== selected.winner.canonicalKey ||
        candidate.rawEntryJson !== undefined,
    )
    .map((candidate) =>
      createCanonicalRepairRemoval(candidate, {
        archiveRemovedTranscript: !relatedSessionIds.has(candidate.entry.sessionId),
        deleteOwnedWindows: false,
      }),
    );
}

function listCanonicalDestinationAliasKeys(
  destinationStore: readonly CanonicalSessionCandidate[],
  winner: CanonicalSessionCandidate,
): string[] {
  return destinationStore
    .map((candidate) => candidate.sessionKey)
    .filter((sessionKey) => sessionKey !== winner.canonicalKey);
}

function applyCanonicalDestinationArtifacts(params: {
  copyWinnerAlias: boolean;
  database: OpenClawAgentDatabase;
  destinationStore: readonly CanonicalSessionCandidate[];
  rehomeDeliveries: boolean;
  winner: CanonicalSessionCandidate;
}): void {
  replaceSessionOwnerInTransaction(
    params.database,
    params.winner.canonicalKey,
    params.winner.entry.owner,
  );
  const destinationAliasKeys = listCanonicalDestinationAliasKeys(
    params.destinationStore,
    params.winner,
  );
  if (destinationAliasKeys.length > 0) {
    if (params.rehomeDeliveries) {
      rehomeSessionDeliveryReferencesForCanonicalRepair(
        params.database,
        params.winner.canonicalKey,
        destinationAliasKeys,
      );
    }
    copySessionNodeArtifactsForRepair(
      params.database,
      params.database,
      destinationAliasKeys,
      params.winner.canonicalKey,
      { includeMembers: false },
    );
  }
  if (!params.copyWinnerAlias || params.winner.sessionKey === params.winner.canonicalKey) {
    return;
  }
  deleteSessionMembersForRepair(params.database, params.winner.canonicalKey);
  copySessionNodeArtifactsForRepair(
    params.database,
    params.database,
    [params.winner.sessionKey],
    params.winner.canonicalKey,
    { includeParticipants: false },
  );
}

async function repairCanonicalSessionGroupsInSingleDatabase(
  groups: readonly SingleDatabaseCanonicalRepairGroup[],
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const first = groups[0];
  if (!first) {
    return [];
  }
  await ensureTranscriptGenerationsForCanonicalRepair(
    groups.flatMap((group) => group.candidates),
    env,
  );
  const destination = first.selected.destination;
  const result = await applySessionEntryLifecycleMutation({
    agentId: destination.agentId,
    env,
    allowCanonicalRepair: true,
    afterUpsertsInTransaction: (database) => {
      rehomeSessionDeliveryReferencesForCanonicalRepairBatch(
        database,
        groups.map((group) => ({
          canonicalKey: group.selected.winner.canonicalKey,
          previousKeys: listCanonicalDestinationAliasKeys(group.candidates, group.selected.winner),
        })),
      );
      for (const group of groups) {
        applyCanonicalDestinationArtifacts({
          copyWinnerAlias: true,
          database,
          destinationStore: group.candidates,
          rehomeDeliveries: false,
          winner: group.selected.winner,
        });
      }
    },
    removals: groups.flatMap((group) =>
      createCanonicalDestinationRemovals(group.candidates, group.selected),
    ),
    skipMaintenance: true,
    storePath: destination.storePath,
    upserts: groups.map((group) => ({
      entry: group.selected.entry,
      sessionKey: group.selected.winner.canonicalKey,
    })),
  });
  return result.archivedTranscriptDirectories;
}

function readRetainedCopy(candidate: CanonicalSessionCandidateFact, env: NodeJS.ProcessEnv) {
  const { agentId, sqlitePath, storePath, sessionKey, canonicalKey, inventoryFact } = candidate;
  if (inventoryFact.rawCompareRequired) {
    return undefined;
  }
  const result = withOpenClawAgentDatabaseReadOnly(
    (db) =>
      runSqliteReadSnapshotSync(db.db, () => {
        const claim = readComparisonClaim(
          db,
          { databaseAgentId: agentId, path: sqlitePath, ownerStorePath: storePath },
          sessionKey,
          canonicalKey,
        );
        // Restoring an archive to compare it would already change a deferred group.
        if (!claim || claim.generations.some((item) => item.coldArchive)) {
          return undefined;
        }
        return {
          ...claim,
          nodeArtifactFingerprint: readSessionNodeArtifactFingerprint(db, sessionKey, canonicalKey),
        };
      }),
    { agentId, path: sqlitePath, env },
  );
  return result.found ? result.value : undefined;
}

function assertNoConflictingReceipts(
  source: Pick<OpenClawAgentDatabase, "db">,
  target: Pick<OpenClawAgentDatabase, "db">,
  row: CanonicalSessionCandidate,
  sessionId: string,
) {
  const keys = new Set<string>();
  for (const receipt of readSessionInputArtifactRows(source, sessionId).inputCompletions) {
    if (receipt.session_key === row.sessionKey) {
      keys.add(receipt.idempotency_key);
    }
  }
  if (!keys.size) {
    return;
  }
  for (const receipt of readSessionInputArtifactRows(target, sessionId).inputCompletions) {
    if (keys.has(receipt.idempotency_key) && receipt.session_key !== row.canonicalKey) {
      throw new Error("Canonical repair found conflicting input completions");
    }
  }
}

function retainedWindowsAreAvailable(
  candidates: readonly CanonicalSessionCandidateFact[],
  params: { cfg: OpenClawConfig; env: NodeJS.ProcessEnv },
) {
  const first = candidates[0]!;
  const destination = resolveCanonicalSessionDestination({
    ...params,
    canonicalKey: first.canonicalKey,
    sourceAgentId: first.agentId,
  });
  const sameFile = createOpenClawAgentDatabasePathMatcher();
  const localKeys = new Set<string>();
  const incoming = candidates.filter((row) => {
    if (!sameFile(row.sqlitePath, destination.sqlitePath)) {
      return true;
    }
    localKeys.add(row.sessionKey);
    return false;
  });
  // Use the writer's projection, including the fallback for malformed JSON.
  for (const row of hydrateCanonicalSessionCandidates(incoming, params.env)) {
    const source = withOpenClawAgentDatabaseReadOnly(
      (db) => {
        const ids = new Set([
          ...readSessionGenerationIdsForKeys(db, [row.sessionKey], { exactStoredKeys: true }),
          ...collectSessionStateIdsForEntry(row.entry),
        ]);
        if (!ids.size) {
          return true;
        }
        // The writer upserts by generation ID, not by key. A renamed session may
        // already own this window outside the group being compared.
        const existing = withOpenClawAgentDatabaseReadOnly(
          (target) => {
            const windows = readSqliteSessionGenerationWindows(target, [], [...ids]);
            let available = true;
            for (const window of windows) {
              if (localKeys.has(window.session_key)) {
                continue;
              }
              available = false;
              // Preserve the writer's hard failure for conflicting receipts.
              assertNoConflictingReceipts(db, target, row, window.session_id);
            }
            return available;
          },
          resolveTargetSqliteOptions(destination, params.env),
        );
        return existing.found ? existing.value : existing.reason === "database-missing";
      },
      { agentId: row.agentId, env: params.env, path: row.sqlitePath },
    );
    if (!source.found || !source.value) {
      return false;
    }
  }
  return true;
}

function safeToConsolidate(
  candidates: readonly CanonicalSessionCandidateFact[],
  params: { cfg: OpenClawConfig; env: NodeJS.ProcessEnv },
) {
  if (!retainedWindowsAreAvailable(candidates, params)) {
    return false;
  }
  if (candidates.length < 2) {
    return true;
  }
  const databaseKey = createOpenClawAgentDatabasePathMatcher().createIndex();
  const files = new Map(candidates.map((row) => [databaseKey(row.sqlitePath), row.agentId]));
  // A second file owned by the same agent isn't the wrong-owner alias repair.
  if (
    files.size < 2 ||
    (new Set(files.values()).size === files.size &&
      !recoveryKeyPattern.test(candidates[0]!.canonicalKey))
  ) {
    return true;
  }
  let first: ReturnType<typeof readRetainedCopy>;
  for (const candidate of candidates) {
    const claim = readRetainedCopy(candidate, params.env);
    if (!claim) {
      return false;
    }
    if (
      first &&
      (first.nodeArtifactFingerprint !== claim.nodeArtifactFingerprint ||
        first.generations.length !== claim.generations.length ||
        first.generations.some(
          (generation, index) =>
            generation.window.session_id !== claim.generations[index]?.window.session_id,
        ) ||
        !claimsMatch(first, claim))
    ) {
      return false;
    }
    first ??= claim;
  }
  return true;
}

async function repairCanonicalSessionGroup(
  candidates: readonly CanonicalSessionCandidate[],
  params: { cfg: OpenClawConfig; env: NodeJS.ProcessEnv },
): Promise<string[]> {
  const selected = selectCanonicalSessionCandidate(candidates, params);
  if (!selected) {
    return [];
  }
  const winner = selected.winner;
  const destination = selected.destination;
  const isSameDatabasePath = createOpenClawAgentDatabasePathMatcher();
  const databaseKey = isSameDatabasePath.createIndex();
  const byDatabase = groupRecords(candidates, (candidate) => databaseKey(candidate.sqlitePath));
  await ensureTranscriptGenerationsForCanonicalRepair(candidates, params.env);

  const destinationStore = byDatabase.get(databaseKey(destination.sqlitePath)) ?? [];
  const archivedDirectories = new Set<string>();
  const winnerInDestination = isSameDatabasePath(winner.sqlitePath, destination.sqlitePath);
  if (!winnerInDestination) {
    const generationIds = new Set([
      ...listSessionGenerationIdsForCanonicalRepair({
        agentId: winner.agentId,
        env: params.env,
        canonicalKey: winner.canonicalKey,
        sourceKeys: [winner.sessionKey],
        storePath: winner.storePath,
      }),
      ...collectSessionStateIdsForEntry(winner.entry),
    ]);
    for (const sessionId of generationIds) {
      if (!sessionId) {
        continue;
      }
      const destinationCollision = destinationStore.find(
        (candidate) => candidate.entry.sessionId === sessionId,
      );
      const [destinationEvents, sourceEvents] = await Promise.all([
        withSessionTranscriptHydrationCaller("doctor", () =>
          loadTranscriptEvents({
            agentId: destinationCollision?.agentId ?? destination.agentId,
            env: params.env,
            sessionId,
            sessionKey: destinationCollision?.sessionKey ?? winner.canonicalKey,
            storePath: destinationCollision?.storePath ?? destination.storePath,
          }),
        ),
        withSessionTranscriptHydrationCaller("doctor", () =>
          loadTranscriptEvents({
            agentId: winner.agentId,
            env: params.env,
            sessionId,
            sessionKey: winner.sessionKey,
            storePath: winner.storePath,
          }),
        ),
      ]);
      const destinationContent = serializeJsonlLines(
        destinationEvents.map((event) => JSON.stringify(event)),
      );
      const sourceContent = serializeJsonlLines(sourceEvents.map((event) => JSON.stringify(event)));
      if (!destinationContent || destinationContent === sourceContent) {
        continue;
      }
      const archiveDirectory = resolveSqliteTranscriptArchiveDirectory({
        agentId: destination.agentId,
        env: params.env,
        path: destination.sqlitePath,
      });
      writeTranscriptArchive({
        archiveDirectory,
        content: destinationContent,
        sessionId,
      });
      archivedDirectories.add(archiveDirectory);
    }
  }
  setCanonicalSqliteSessionMainKey(
    openOpenClawAgentDatabase(resolveTargetSqliteOptions(destination, params.env)),
    params.cfg.session?.mainKey,
  );
  const winnerResult = await applySessionEntryLifecycleMutation({
    agentId: destination.agentId,
    env: params.env,
    allowCanonicalRepair: true,
    afterUpsertsInTransaction: (destinationDatabase) => {
      applyCanonicalDestinationArtifacts({
        copyWinnerAlias: winnerInDestination,
        database: destinationDatabase,
        destinationStore,
        rehomeDeliveries: true,
        winner,
      });
      if (!winnerInDestination) {
        copySessionOwnedStateForCanonicalRepair({
          canonicalKey: winner.canonicalKey,
          env: params.env,
          destinationDatabase,
          preferredEntry: selected.entry,
          preferredSessionKey: winner.sessionKey,
          source: winner,
          sourceEntries: [winner.entry],
          sourceKeys: [winner.sessionKey],
        });
      }
    },
    removals: createCanonicalDestinationRemovals(destinationStore, selected),
    skipMaintenance: true,
    storePath: destination.storePath,
    upserts: [{ entry: selected.entry, sessionKey: winner.canonicalKey }],
  });
  for (const directory of winnerResult.archivedTranscriptDirectories) {
    archivedDirectories.add(directory);
  }

  for (const [sqlitePath, storeCandidates] of byDatabase) {
    if (isSameDatabasePath(sqlitePath, destination.sqlitePath)) {
      continue;
    }
    const storeCandidate = storeCandidates[0]!;
    const result = await applySessionEntryLifecycleMutation({
      agentId: storeCandidate.agentId,
      env: params.env,
      allowCanonicalRepair: true,
      removals: storeCandidates.map((candidate) =>
        createCanonicalRepairRemoval(candidate, {
          archiveRemovedTranscript: true,
          deleteOwnedWindows: true,
          deliveryCleanupKeys: [winner.canonicalKey],
        }),
      ),
      skipMaintenance: true,
      storePath: storeCandidate.storePath,
    });
    for (const directory of result.archivedTranscriptDirectories) {
      archivedDirectories.add(directory);
    }
  }
  return [...archivedDirectories];
}

async function repairCanonicalLocalPlacementKeys(
  keys: ReadonlyMap<string, CanonicalPlacementKey | null>,
  params: { apply: boolean; env: NodeJS.ProcessEnv },
): Promise<number> {
  if (keys.size === 0) {
    return 0;
  }
  const repairs = await withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
    ({ db }) => {
      if (!tableExists(db, "worker_session_placements")) {
        return [];
      }
      return executeSqliteQuerySync(
        db,
        getNodeSqliteKysely<StateDatabase>(db)
          .selectFrom("worker_session_placements")
          .select(["agent_id", "session_id", "session_key"])
          .where("session_id", "in", sqliteStringSet([...keys.keys()]))
          .where("state", "=", "local")
          .where("turn_claim_owner", "is", null),
      ).rows.flatMap((row) => {
        const key = keys.get(row.session_id);
        return key && key.agentId === row.agent_id && key.foldedKey === row.session_key
          ? [{ sessionId: row.session_id, ...key }]
          : [];
      });
    },
    { env: params.env },
  );
  if (!params.apply || !repairs?.length) {
    return repairs?.length ?? 0;
  }
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      let updated = 0;
      for (const repair of repairs) {
        const result = executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<StateDatabase>(db)
            .updateTable("worker_session_placements")
            .set({ session_key: repair.canonicalKey })
            .where("session_id", "=", repair.sessionId)
            .where("agent_id", "=", repair.agentId)
            .where("session_key", "=", repair.foldedKey)
            .where("state", "=", "local")
            .where("turn_claim_owner", "is", null),
        );
        updated += Number(result.numAffectedRows);
      }
      return updated;
    },
    { env: params.env },
    { operationLabel: "doctor.repair-canonical-local-placement-keys" },
  );
}

export async function repairCanonicalSessionKeys(params: {
  apply: boolean;
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  legacyMigration?: LegacyMainSessionMigrationResult;
}): Promise<CanonicalSessionKeyRepairReport> {
  const env = params.env ?? process.env;
  const stores = projectExistingAgentDatabaseTargets(
    resolveAllAgentSessionStoreTargetsSync(params.cfg, { env, recoverRegisteredDatabases: true }),
    env,
    params.cfg,
  );
  const archivedTranscriptDirectories = new Set<string>();
  let repairBatches = 0;
  let repairedGroups = 0;
  if (params.apply) {
    for (const store of stores) {
      const options = resolveTargetSqliteOptions(store, env);
      const stored = withOpenClawAgentDatabaseReadOnly(readStoredCanonicalSessionMainKey, options);
      if (!stored.found || stored.value !== normalizeMainKey(params.cfg.session?.mainKey)) {
        setCanonicalSqliteSessionMainKey(
          openOpenClawAgentDatabase(options),
          params.cfg.session?.mainKey,
        );
      }
    }
  }
  const deferredKeys = new Set<string>();
  for (const outcome of params.legacyMigration?.outcomes ?? []) {
    if (
      !outcome.resolved &&
      outcome.canonicalKey &&
      (outcome.kind === "linked-parent" ||
        outcome.kind === "divergent-canonical" ||
        outcome.kind === "divergent-aliases")
    ) {
      deferredKeys.add(outcome.canonicalKey);
      for (const source of outcome.sourceKeys ?? []) {
        deferredKeys.add(source);
      }
    }
  }
  const repairContext = { cfg: params.cfg, env, deferredKeys };
  let plan = collectCanonicalSessionRepairPlan(repairContext, stores);
  // Decide before moving any child. Replanning after each write must not hash
  // every remaining transcript again. Recheck only the next group at commit.
  if (params.apply) {
    const before = deferredKeys.size;
    for (const group of plan.groups) {
      if (!safeToConsolidate(group.candidates, repairContext)) {
        deferredKeys.add(group.groupKey);
      }
    }
    if (deferredKeys.size !== before) {
      plan = collectCanonicalSessionRepairPlan(repairContext, stores);
    }
  }
  const foundGroups = plan.groups.length;
  let removedRows = plan.groups.reduce((total, group) => total + group.removedRows, 0);
  const skipped = new Set<string>();
  if (params.apply) {
    while (plan.groups.length > 0) {
      if (plan.preparation.length) {
        const prepared = hydrateCanonicalSessionCandidates(plan.preparation, env);
        const batches: SingleDatabaseCanonicalRepairGroup[] = [];
        for (const candidates of groupRecords(prepared, (item) => item.canonicalKey).values()) {
          const selected = selectCanonicalSessionCandidate(candidates, repairContext);
          if (!selected) {
            throw new Error("Cannot select a recovery session to preserve.");
          }
          const { agentId, storePath, sqlitePath } = candidates[0]!;
          batches.push({
            candidates,
            selected: { ...selected, destination: { agentId, storePath, sqlitePath } },
          });
        }
        await repairCanonicalSessionGroupsInSingleDatabase(batches, env);
        repairBatches++;
        const next = collectCanonicalSessionRepairPlan(repairContext, stores);
        const pending = new Set(next.groups.map((group) => group.groupKey));
        repairedGroups += plan.groups.filter((group) => !pending.has(group.groupKey)).length;
        plan = next;
        continue;
      }
      const nextGroup = plan.groups[0]!;
      if (repairBatches && !safeToConsolidate(nextGroup.candidates, repairContext)) {
        deferredKeys.add(nextGroup.groupKey);
        removedRows -= nextGroup.removedRows;
        plan = collectCanonicalSessionRepairPlan(repairContext, stores);
        plan.groups = plan.groups.filter((group) => !skipped.has(group.groupKey));
        continue;
      }
      const candidateGroups = plan.groups.slice(0, CANONICAL_SESSION_REPAIR_BATCH_GROUP_LIMIT);
      const hydrated = hydrateCanonicalSessionCandidates(
        candidateGroups.flatMap((candidateGroup) => candidateGroup.candidates),
        env,
      );
      let hydratedOffset = 0;
      const hydratedGroups = candidateGroups.map((candidateGroup) => {
        const candidates = hydrated.slice(
          hydratedOffset,
          hydratedOffset + candidateGroup.candidates.length,
        );
        hydratedOffset += candidateGroup.candidates.length;
        return candidates;
      });
      const candidates = hydratedGroups[0]!;
      const singleDatabaseGroup = resolveSingleDatabaseCanonicalRepairGroup(candidates, {
        cfg: params.cfg,
        env,
      });
      const batch = singleDatabaseGroup ? [singleDatabaseGroup] : [];
      if (singleDatabaseGroup) {
        for (const nextCandidates of hydratedGroups.slice(1)) {
          const nextSingleDatabaseGroup = resolveSingleDatabaseCanonicalRepairGroup(
            nextCandidates,
            {
              cfg: params.cfg,
              env,
            },
          );
          if (
            !nextSingleDatabaseGroup ||
            !isSameOpenClawAgentDatabasePath(
              nextSingleDatabaseGroup.selected.destination.sqlitePath,
              singleDatabaseGroup.selected.destination.sqlitePath,
            )
          ) {
            break;
          }
          batch.push(nextSingleDatabaseGroup);
        }
      }
      const directories = singleDatabaseGroup
        ? await repairCanonicalSessionGroupsInSingleDatabase(batch, env)
        : await repairCanonicalSessionGroup(candidates, { cfg: params.cfg, env }).catch(
            (error: unknown) => {
              if (!(error instanceof UnreadableInputCompletionError)) {
                throw error;
              }
              return null;
            },
          );
      if (directories === null) {
        skipped.add(candidateGroups[0]!.groupKey);
        plan.groups.shift();
        continue;
      }
      for (const directory of directories) {
        archivedTranscriptDirectories.add(directory);
      }
      repairBatches += 1;
      repairedGroups += singleDatabaseGroup ? batch.length : 1;
      plan = collectCanonicalSessionRepairPlan(repairContext, stores);
      if (skipped.size) {
        plan.groups = plan.groups.filter((group) => !skipped.has(group.groupKey));
      }
    }
  }
  const localPlacementKeys = await repairCanonicalLocalPlacementKeys(plan.placementKeys, {
    apply: params.apply,
    env,
  });
  if (skipped.size) {
    throw new Error(
      `Unreadable saved input result. Session groups repaired: ${repairedGroups}; skipped: ${skipped.size}. ` +
        'Keep both copies and ask for help before retrying. Learn more: openclaw docs "Get support"',
    );
  }
  return {
    archivedTranscriptDirectories: [...archivedTranscriptDirectories].toSorted(),
    ...(plan.deferredRecoveryGroups ? { deferredRecoveryGroups: plan.deferredRecoveryGroups } : {}),
    localPlacementKeys,
    foundGroups,
    repairBatches,
    removedRows,
    repairedGroups,
    scannedStores: stores.length,
  };
}
