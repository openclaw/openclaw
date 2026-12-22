import type { WorkerTaskControl } from "@openclaw/worker-runtime/worker";
import { beginEngineStoreReadSnapshot } from "../../infra/database-engine/adapters.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { sqlPublicationAnchor } from "../../infra/sql-connection.js";
import { withSqlitePostCommitPublications } from "../../infra/sqlite-post-commit.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import {
  assertOpenClawAgentDatabaseIdentity,
  readOpenClawAgentDatabaseIdentity,
} from "../../state/openclaw-agent-db-identity.js";
import {
  retainOpenClawAgentDatabaseReadOnly,
  withOpenClawAgentDatabaseReadOnly,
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
import { parseSessionEntryJson, selectSessionEntryRows } from "./session-accessor.sqlite-status.js";
import type { SessionEntrySummary } from "./session-accessor.types.js";
import {
  assertCanonicalSqliteSessionKeysCurrent,
  readWithCanonicalSessionReaderContinuation,
} from "./session-canonical-key.js";
import { captureSessionEntryReadSource } from "./session-entry-read-source.js";
import type {
  SessionEntryListWorkerInput,
  SessionEntryListWorkerResult,
} from "./session-entry-read.types.js";
import type {
  SessionStoreProjectionWorkerInput,
  SessionStoreProjectionWorkerResult,
} from "./session-store-projection.types.js";

/** Cleanup selects identity columns before materializing metadata in the same worker snapshot. */
export async function readSessionEntryList(
  request: SessionEntryListWorkerInput,
): Promise<Omit<SessionEntryListWorkerResult, "kind">> {
  const scope = {
    ...request.scope,
    env: cloneEnvWithPlatformSemantics(request.scope.env ?? process.env),
  };
  const listing =
    scope.cleanupSession === undefined
      ? await import("./session-accessor.sqlite-entry-list.read.js")
      : undefined;
  const resolveScope = listing
    ? (await import("./session-accessor.sqlite-read-scope.js")).resolveSqliteScope
    : undefined;
  const cleanup =
    scope.cleanupSession === undefined ? undefined : await import("./plugin-host-cleanup.js");
  let source: SessionEntryListWorkerResult["source"];
  let revision: string | undefined;
  let unchanged: true | undefined;
  let nextCronRunUpdatedAt: number | null = null;
  let nextCronRunSessionKey: string | null = null;

  const result = withOpenClawAgentDatabaseReadOnly(
    (database) =>
      readWithCanonicalSessionReaderContinuation(database, request.continuation, () => {
        source = captureSessionEntryReadSource(database, request.expectedIdentity);
        if (scope.cleanupSession === undefined) {
          const read = () =>
            listing!.listSqliteSessionEntriesFromDatabase(
              database,
              resolveScope!({ ...scope, sessionKey: "" }),
              scope,
              {
                captureCronRunUpdatedAt: (value) => (nextCronRunUpdatedAt = value),
                captureCronRunSessionKey: (value) => (nextCronRunSessionKey = value),
              },
            );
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
    ...(scope.expiredCronRuns ? { nextCronRunUpdatedAt } : {}),
    ...(scope.cronRetention ? { nextCronRunSessionKey } : {}),
  };
}

export function readSessionStoreProjection(
  request: SessionStoreProjectionWorkerInput,
  sendPage: (entries: SessionEntrySummary[]) => Promise<void>,
  control: WorkerTaskControl,
): Promise<SessionStoreProjectionWorkerResult> {
  return control.runNativeSection(async () => {
    const { agentId, path } = request.database;
    const env = cloneEnvWithPlatformSemantics(request.env);
    const retained = retainOpenClawAgentDatabaseReadOnly({ agentId, path, env });
    if (!retained.found) {
      return { kind: "session-store-projection" };
    }
    const { database, claim } = retained;
    try {
      assertOpenClawAgentDatabaseIdentity(database, request.expectedIdentity);
      const { identity, birthtime, filename } = readOpenClawAgentDatabaseIdentity(database);
      if (typeof identity !== "string") {
        throw new Error("Resident session projection requires a durable store");
      }
      const snapshot = beginEngineStoreReadSnapshot(database.db);
      try {
        assertCanonicalSqliteSessionKeysCurrent(database);
        const rows = selectSessionEntryRows(database, "list")
          .select(["current_session_id", "updated_at"])
          .orderBy("session_key")
          .limit(128);
        let after: string | undefined;
        for (;;) {
          control.throwIfCancelled();
          const page = after === undefined ? rows : rows.where("session_key", ">", after);
          const entries: SessionEntrySummary[] = [];
          let bytes = 0;
          let count = 0;
          for (const row of iterateSqliteQuerySync(database.db, page)) {
            // A single large row must still advance the cursor.
            bytes += Buffer.byteLength(row.entry_json);
            if (count && bytes > 1024 * 1024) {
              break;
            }
            count++;
            after = row.session_key;
            if (isInternalSessionEffectsKey(row.session_key)) {
              continue;
            }
            const entry = parseSessionEntryJson(row, "list");
            if (entry) {
              validateDeliveryCanonicalSessionEntry(row.session_key, entry);
              entries.push({ sessionKey: row.session_key, entry });
            }
          }
          if (entries.length) {
            await sendPage(entries);
          }
          if (!count) {
            break;
          }
        }
        claim.assertCurrent();
      } finally {
        snapshot.close();
      }
      return { kind: "session-store-projection", source: { identity, birthtime, filename } };
    } finally {
      claim.release();
    }
  });
}
