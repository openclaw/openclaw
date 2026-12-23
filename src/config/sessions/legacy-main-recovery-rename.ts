import { isDeepStrictEqual } from "node:util";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import { groupPluginRecords as groupRecords } from "../../plugins/record-groups.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { createOpenClawAgentDatabasePathMatcher } from "../../state/openclaw-agent-db.paths.js";
import {
  createRecoveryKeyAllocator,
  readStoredRecoveryKeys,
  recoveryKeyIndex,
} from "./legacy-main-recovery-keys.js";
import { mutateLegacySessionClaims } from "./legacy-main-session-migration-operations.js";
import type { PhysicalStore } from "./legacy-main-session-migration.contract.js";
import { readExactSessionEntryRowForCanonicalRepair } from "./session-accessor.sqlite-canonical-read.js";
import { rehomeSqliteSessionDeliveryReferencesForCanonicalRepair } from "./session-accessor.sqlite-canonical-repair.js";
import {
  deleteLegacySessionEntryRows,
  writeSessionEntry,
} from "./session-accessor.sqlite-entry-store.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import { writeSessionClaimForRepair } from "./session-claim-repair-copy.js";
import type { SessionEntry } from "./types.js";

type RecoveryRow = {
  agentId: string;
  index: number;
  key: string;
  sessionId: string;
  store: PhysicalStore;
  stored: "session" | "retained" | "archive";
};

function readRecoveryRows(store: PhysicalStore, env: NodeJS.ProcessEnv): RecoveryRow[] {
  const result = withOpenClawAgentDatabaseReadOnly(readStoredRecoveryKeys, {
    agentId: store.databaseAgentId,
    env,
    path: store.path,
  });
  if (!result.found) {
    return [];
  }
  return [
    ...result.value.nodes.map((row) =>
      Object.assign(row, {
        stored: row.entry_json === "{}" ? ("retained" as const) : ("session" as const),
      }),
    ),
    ...result.value.archives.map((row) => Object.assign(row, { stored: "archive" as const })),
  ].flatMap(({ session_key: key, session_id: sessionId, stored }) => {
    const agentId = parseAgentSessionKey(key)?.agentId ?? store.databaseAgentId;
    const index = recoveryKeyIndex(key, agentId);
    return index === undefined ? [] : [{ agentId, index, key, sessionId, store, stored }];
  });
}

function rewriteRecoveryParents(
  database: OpenClawAgentDatabase,
  previousKeys: readonly string[],
  nextKey: string,
): void {
  const children = executeSqliteQuerySync(
    database.db,
    getSessionKysely(database.db)
      .selectFrom("session_nodes")
      .select("session_key")
      .where((eb) =>
        eb.or([
          eb("parent_session_key", "in", previousKeys),
          eb("spawned_by", "in", previousKeys),
          eb("fork_source_session_key", "in", previousKeys),
        ]),
      ),
  ).rows;
  const rename = (key: string | undefined) =>
    key !== undefined && previousKeys.includes(key) ? nextKey : key;
  for (const { session_key: childKey } of children) {
    const child = readExactSessionEntryRowForCanonicalRepair(database, childKey)?.entry;
    if (!child) {
      continue;
    }
    const entry: SessionEntry = { ...child };
    if (child.parentSessionKey) {
      entry.parentSessionKey = rename(child.parentSessionKey);
    }
    if (child.spawnedBy) {
      entry.spawnedBy = rename(child.spawnedBy);
    }
    if (child.forkSource) {
      entry.forkSource = {
        ...child.forkSource,
        sessionKey: rename(child.forkSource.sessionKey) ?? child.forkSource.sessionKey,
      };
    }
    writeSessionEntry(database, childKey, entry, {
      allowStoredAliases: true,
      previousEntry: child,
    });
  }
}

async function renameRecoverySession(params: {
  env: NodeJS.ProcessEnv;
  keys: readonly string[];
  nextKey: string;
  store: PhysicalStore;
}): Promise<void> {
  const read = (database: Pick<OpenClawAgentDatabase, "agentId" | "db" | "path">) =>
    params.keys.flatMap((key) => {
      const entry = readExactSessionEntryRowForCanonicalRepair(database, key)?.entry;
      return entry ? [{ key, entry }] : [];
    });
  const source = withOpenClawAgentDatabaseReadOnly(read, {
    agentId: params.store.databaseAgentId,
    env: params.env,
    path: params.store.path,
  });
  if (!source.found || source.value.length === 0) {
    return;
  }
  const claims = source.value.toSorted(
    (left, right) => (right.entry.updatedAt ?? 0) - (left.entry.updatedAt ?? 0),
  );
  await mutateLegacySessionClaims(
    {
      claims,
      env: params.env,
      operationLabel: "session-migration.legacy-main-quarantine",
      store: params.store,
    },
    (database) => {
      if (!isDeepStrictEqual(read(database), source.value)) {
        throw new Error(`Recovery session changed before rename: ${params.keys[0]}`);
      }
      const previousKeys = claims.map((claim) => claim.key);
      writeSessionClaimForRepair(database, params.nextKey, claims[0]!.entry);
      rehomeSqliteSessionDeliveryReferencesForCanonicalRepair(
        database,
        params.nextKey,
        previousKeys,
      );
      deleteLegacySessionEntryRows(database, previousKeys, params.nextKey, {
        rehomeMembers: true,
        validatedEntries: new Map(claims.map((claim) => [claim.key, claim.entry])),
      });
      rewriteRecoveryParents(database, previousKeys, params.nextKey);
    },
  );
}

export async function separateSharedRecoveryKeys(params: {
  env: NodeJS.ProcessEnv;
  resolveDestination: (agentId: string) => PhysicalStore;
  stores: readonly PhysicalStore[];
}): Promise<void> {
  const isSameDatabasePath = createOpenClawAgentDatabasePathMatcher();
  const rows = params.stores.flatMap((store) => readRecoveryRows(store, params.env));
  for (const [agentId, agentRows] of groupRecords(rows, (row) => row.agentId)) {
    if (!agentRows.some((row) => row.stored === "session")) {
      continue;
    }
    const destination = params.resolveDestination(agentId);
    const scanned = params.stores.some((store) => isSameDatabasePath(store.path, destination.path));
    const known = scanned
      ? agentRows
      : [
          ...agentRows,
          ...readRecoveryRows(destination, params.env).filter((row) => row.agentId === agentId),
        ];
    const allocate = createRecoveryKeyAllocator({
      env: params.env,
      ownerAgentId: agentId,
      stores: [destination, ...params.stores],
    });
    for (const [index, shared] of groupRecords(known, (row) => String(row.index))) {
      const fullKey = `agent:${agentId}:legacy-main-conflict-${index}`;
      const rank = (row: RecoveryRow) =>
        [
          isSameDatabasePath(row.store.path, destination.path) ? 0 : 1,
          row.stored === "archive" ? 1 : 0,
          row.key === fullKey ? 0 : 1,
          row.store.path,
          row.key,
        ].join("\0");
      const holder = shared.toSorted((left, right) => rank(left).localeCompare(rank(right)))[0]!;
      const others = shared.filter(
        (row) => row.stored === "session" && row.sessionId !== holder.sessionId,
      );
      for (const [, sameSession] of groupRecords(others, (row) => row.sessionId)) {
        const nextKey = allocate();
        for (const [, copies] of groupRecords(sameSession, (row) => row.store.path)) {
          await renameRecoverySession({
            env: params.env,
            keys: copies.map((row) => row.key),
            nextKey,
            store: copies[0]!.store,
          });
        }
      }
    }
  }
}
