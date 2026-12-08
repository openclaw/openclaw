import { sql } from "kysely";
import { jsonObjectFieldsForScan } from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { sqlPublicationAnchor } from "../../infra/sql-connection.js";
import { withSqlitePostCommitPublications } from "../../infra/sqlite-post-commit.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import {
  withOpenClawAgentDatabaseReadOnly,
  type OpenClawAgentReadOnlyDatabase,
} from "../../state/openclaw-agent-db-readonly.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import { cloneEnvWithPlatformSemantics } from "../config-env-vars.js";
import { isInternalSessionEffectsKey } from "./internal-session-key.js";
import { validateDeliveryCanonicalSessionEntry } from "./session-accessor.sqlite-entry-read.js";
import {
  cacheValidityTokensEqual,
  readSessionEntryCacheValidityToken,
} from "./session-accessor.sqlite-entry-revision.js";
import { readSelectedSessionEntriesInDatabase } from "./session-accessor.sqlite-entry-selected.read.js";
import { parseSessionEntryJson } from "./session-accessor.sqlite-status.js";
import {
  assertCanonicalSqliteSessionKeysCurrent,
  readWithCanonicalSessionReaderContinuation,
} from "./session-canonical-key.js";
import {
  matchesSessionEntryKey,
  type SessionEntryKeySelection,
} from "./session-entry-key-selection.js";
import { captureSessionEntryReadSource } from "./session-entry-read-source.js";
import type {
  SessionEntryListWorkerInput,
  SessionEntryListWorkerResult,
} from "./session-entry-read.types.js";
import { LEGACY_SESSION_ENTRY_STATE_FIELDS } from "./session-entry-state-format.js";

const RESTART_RECOVERY_PAGE_ROWS = 128;
const RESTART_RECOVERY_ROW_BYTES = 64 * 1024;
const restartRecoveryFields = {
  sessionId: true,
  updatedAt: true,
  archivedAt: true,
  lifecycleRevision: true,
  lifecycleRunId: true,
  lifecycleRestartScope: true,
  activeWriterRunId: true,
  resumeAfterRestart: { scope: true },
  mainRestartRecovery: { cycleId: true, tombstone: true },
  delivery: true,
  groupId: true,
  status: true,
  room: true,
  groupChannel: true,
  provider: true,
  lastProvider: true,
  channel: true,
  lastChannel: true,
  pendingFinalDelivery: { kind: true },
  ...Object.fromEntries(LEGACY_SESSION_ENTRY_STATE_FIELDS.map((key) => [key, true] as const)),
} as const;

function readRestartRecoveryPage(database: OpenClawAgentReadOnlyDatabase, after: string) {
  assertCanonicalSqliteSessionKeysCurrent(database);
  const db = getNodeSqliteKysely<OpenClawAgentKyselyDatabase>(database.db);
  const rows = db
    .selectFrom("session_nodes")
    .select(["session_key", "current_session_id", "updated_at"])
    .select(
      jsonObjectFieldsForScan(
        database.db,
        /* kysely-allow-raw: Project the canonical session row before crossing the driver. */ sql.ref(
          "entry_json",
        ),
        restartRecoveryFields,
      ).as("entry_json"),
    )
    .where("session_key", ">", after)
    .orderBy("session_key")
    .limit(RESTART_RECOVERY_PAGE_ROWS);
  const entries: SessionEntryListWorkerResult["entries"] = [];
  let last: string | undefined;
  let count = 0;
  for (const row of iterateSqliteQuerySync(
    database.db,
    db
      .selectFrom(rows.as("restart_rows"))
      .select(["session_key", "current_session_id", "updated_at"])
      .select((eb) =>
        eb
          .case()
          .when(eb.fn<number>("octet_length", ["entry_json"]), "<=", RESTART_RECOVERY_ROW_BYTES)
          .then(eb.ref("entry_json"))
          .else(null)
          .end()
          .as("entry_json"),
      )
      .orderBy("session_key"),
  )) {
    last = row.session_key;
    count++;
    if (isInternalSessionEffectsKey(row.session_key)) {
      continue;
    }
    if (row.entry_json === null) {
      throw new Error("Restart recovery session metadata exceeds its 64 KiB row budget");
    }
    const entry = parseSessionEntryJson({ ...row, entry_json: row.entry_json }, "list");
    if (entry) {
      validateDeliveryCanonicalSessionEntry(row.session_key, entry);
      entries.push({ sessionKey: row.session_key, entry });
    }
  }
  return { entries, nextKey: count === RESTART_RECOVERY_PAGE_ROWS ? last : undefined };
}

function selectSessionKeys(
  database: OpenClawAgentReadOnlyDatabase,
  selection: SessionEntryKeySelection,
): readonly string[] {
  if (selection.kind === "exact") {
    return selection.keys;
  }
  const query = getNodeSqliteKysely<OpenClawAgentKyselyDatabase>(database.db)
    .selectFrom("session_nodes")
    .select("session_key")
    .orderBy("session_key");
  const keys: string[] = [];
  if (selection.kind === "segment") {
    // A segment can be anywhere in the key. Scan the covering key index without opening payloads.
    for (const { session_key } of iterateSqliteQuerySync(database.db, query)) {
      if (matchesSessionEntryKey(session_key, selection)) {
        keys.push(session_key);
      }
    }
    return keys;
  }
  // Shared stores can contain several logical agents. Seek between indexed namespaces.
  let after = "agent:";
  while (true) {
    const [{ session_key: first } = {}] = executeSqliteQuerySync(
      database.db,
      query.where("session_key", ">", after).where("session_key", "<", "agent;").limit(1),
    ).rows;
    if (first === undefined) {
      return keys;
    }
    const end = first.indexOf(":", "agent:".length);
    if (end <= "agent:".length) {
      after = first;
      continue;
    }
    const owner = first.slice(0, end);
    after = `${owner};`;
    if (selection.kind === "agent-rest") {
      for (const rest of selection.rests) {
        keys.push(`${owner}:${rest}`);
      }
    } else {
      const namespace = `${owner}:${selection.namespace}`;
      for (const { session_key } of iterateSqliteQuerySync(
        database.db,
        query
          .where("session_key", ">=", `${namespace}:`)
          .where("session_key", "<", `${namespace};`),
      )) {
        keys.push(session_key);
      }
    }
  }
}

/** Cleanup selects identity columns before materializing metadata in the same worker snapshot. */
export async function readSessionEntryList(
  request: SessionEntryListWorkerInput,
): Promise<Omit<SessionEntryListWorkerResult, "kind">> {
  const scope = {
    ...request.scope,
    env: cloneEnvWithPlatformSemantics(request.scope.env ?? process.env),
  };
  const listing =
    scope.cleanupSession === undefined &&
    scope.promptCacheSince === undefined &&
    scope.restartRecoveryAfter === undefined
      ? await import("./session-accessor.sqlite-entry-list.read.js")
      : undefined;
  const resolveScope = listing
    ? (await import("./session-accessor.sqlite-read-scope.js")).resolveSqliteScope
    : undefined;
  const cleanup =
    scope.cleanupSession === undefined ? undefined : await import("./plugin-host-cleanup.js");
  const recovery =
    scope.promptCacheSince === undefined
      ? undefined
      : await import("./session-prompt-cache-recovery.worker.js");
  let promptCacheKeys: string[] | undefined;
  let source: SessionEntryListWorkerResult["source"];
  let revision: string | undefined;
  let unchanged: true | undefined;
  let nextCronRunUpdatedAt: number | null = null;
  let nextCronRunSessionKey: string | null = null;
  let nextRestartRecoveryKey: string | undefined;

  const result = withOpenClawAgentDatabaseReadOnly(
    (database) =>
      readWithCanonicalSessionReaderContinuation(database, request.continuation, () => {
        source = captureSessionEntryReadSource(database, request.expectedIdentity);
        if (scope.restartRecoveryAfter !== undefined) {
          const page = runSqliteReadSnapshotSync(database.db, () =>
            readRestartRecoveryPage(database, scope.restartRecoveryAfter!),
          );
          nextRestartRecoveryKey = page.nextKey;
          return page.entries;
        }
        if (recovery && scope.promptCacheSince !== undefined) {
          promptCacheKeys = recovery.readPromptCacheRecoveryKeys(database, scope.promptCacheSince);
          return [];
        }
        if (scope.cleanupSession === undefined) {
          const read = (listScope = scope) =>
            listing!.listSqliteSessionEntriesFromDatabase(
              database,
              resolveScope!({ ...scope, sessionKey: "" }),
              listScope,
              {
                captureCronRunUpdatedAt: (value) => (nextCronRunUpdatedAt = value),
                captureCronRunSessionKey: (value) => (nextCronRunSessionKey = value),
              },
            );
          const keySelection = scope.keySelection;
          if (keySelection) {
            return runSqliteReadSnapshotSync(database.db, () =>
              read({ ...scope, sessionKeys: selectSessionKeys(database, keySelection) }),
            );
          }
          if (
            scope.projection !== "list" ||
            scope.includeParticipants !== false ||
            scope.sessionKeys !== undefined ||
            scope.cronRetention ||
            scope.expiredCronRuns ||
            scope.readConsistency === "latest" ||
            database.db.isTransaction
          ) {
            return read();
          }
          const current = readSessionEntryCacheValidityToken(database.db);
          const token =
            current.siblingWriteRevision === undefined
              ? undefined
              : JSON.stringify([
                  readOpenClawAgentDatabaseIdentity(database).incarnation,
                  current.siblingWriteRevision,
                  current.sessionNodesGeneration,
                  current.schemaVersion,
                ]);
          if (token !== undefined && request.ifRevision === token) {
            revision = token;
            unchanged = true;
            return [];
          }
          const entries = runSqliteReadSnapshotSync(database.db, read);
          // Publish a committed revision only when the read crossed no writer receipt.
          if (cacheValidityTokensEqual(current, readSessionEntryCacheValidityToken(database.db))) {
            revision = token;
          }
          return entries;
        }
        return withSqlitePostCommitPublications(sqlPublicationAnchor(database.db), () =>
          runSqliteReadSnapshotSync(database.db, () => {
            const identities = executeSqliteQuerySync(
              database.db,
              getNodeSqliteKysely<OpenClawAgentKyselyDatabase>(database.db)
                .selectFrom("session_nodes")
                .select(["session_key as sessionKey", "current_session_id as sessionId"])
                .orderBy("session_key"),
            ).rows;
            const keys = identities
              .filter((row) =>
                cleanup!.matchesPluginHostCleanupSession(row.sessionKey, row, scope.cleanupSession),
              )
              .map((row) => row.sessionKey);
            const entries = new Map(
              readSelectedSessionEntriesInDatabase(database, keys).map((entry) => [
                entry.sessionKey,
                entry,
              ]),
            );
            return keys.flatMap((key) => {
              const entry = entries.get(key);
              return entry ? [entry] : [];
            });
          }),
        );
      }),
    { ...request.database, env: scope.env },
  );
  if (!result.found && request.expectedIdentity?.key.startsWith("file:")) {
    throw new Error("Session listing lost its captured physical owner");
  }
  return {
    entries: result.found ? result.value : [],
    source,
    revision,
    unchanged,
    nextRestartRecoveryKey,
    ...(recovery ? { promptCacheKeys: promptCacheKeys ?? [] } : {}),
    ...(scope.expiredCronRuns ? { nextCronRunUpdatedAt } : {}),
    ...(scope.cronRetention ? { nextCronRunSessionKey } : {}),
  };
}
