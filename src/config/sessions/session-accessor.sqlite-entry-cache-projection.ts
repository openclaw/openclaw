import { executeSqliteQuerySync, iterateSqliteQuerySync } from "../../infra/kysely-sync.js";
import { readSqliteDatabaseWriteRevision } from "../../infra/sqlite-database-admission.js";
import { freezeJsonSnapshot } from "../../shared/immutable-data.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import type {
  SessionEntryCacheDatabase,
  SessionEntryCacheSnapshot,
} from "./session-accessor.sqlite-entry-cache.types.js";
import {
  hasSqliteSessionOwnerColumns,
  readSqliteSessionOwner,
} from "./session-accessor.sqlite-owner-projection.js";
import {
  projectSqliteSessionParticipantsBatch,
  readSqliteSessionParticipantProjection,
} from "./session-accessor.sqlite-participant-projection.js";
import { parseSessionEntryJson, selectSessionEntryRows } from "./session-accessor.sqlite-status.js";
import type { ValidatedSessionMetadata } from "./session-canonical-key.js";
import type { SessionEntryProjection } from "./session-entry-snapshot-values.js";
import type { SessionEntrySnapshot } from "./session-entry-snapshots.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";
import type { SessionEntry } from "./types.js";

type SessionEntryCacheTables = Pick<OpenClawAgentKyselyDatabase, "session_nodes">;

export function loadSessionEntrySnapshot(
  database: SessionEntryCacheDatabase,
  projection: SessionEntryProjection = "list",
  prepared?: ValidatedSessionMetadata,
  deferParticipants = false,
): SessionEntryCacheSnapshot {
  const metadata =
    prepared?.writeRevision !== undefined &&
    prepared.writeRevision === readSqliteDatabaseWriteRevision(database.db)
      ? prepared
      : undefined;
  const parsedEntries = metadata?.entries ?? new Map<string, SessionEntry>();
  const keys = metadata?.keys ?? [];
  if (!metadata) {
    for (const row of iterateSqliteQuerySync(
      database.db,
      selectSessionEntryRows(database, projection)
        .select(["current_session_id", "updated_at"])
        .orderBy("session_key"),
    )) {
      keys.push(row.session_key);
      const entry = parseSessionEntryJson(row, projection);
      if (entry) {
        parsedEntries.set(row.session_key, entry);
      }
    }
  }
  const entries = deferParticipants
    ? parsedEntries
    : projectSqliteSessionParticipantsBatch(database.db, parsedEntries);
  return {
    entries,
    keys,
  };
}

export type SessionEntrySideMetadata = Pick<
  SessionEntry,
  "owner" | "participants" | "participantCount"
>;

export function readSessionEntrySideMetadata(
  database: SessionEntryCacheDatabase,
  sessionKey: string,
  participants?: Pick<SessionEntry, "participants" | "participantCount">,
): SessionEntrySideMetadata {
  const ownerRow = hasSqliteSessionOwnerColumns(database.db)
    ? executeSqliteQuerySync(
        database.db,
        getTranscriptKysely<SessionEntryCacheTables>(database.db)
          .selectFrom("session_nodes")
          .select([
            "owner_actor_type",
            "owner_actor_id",
            "owner_assigned_by_type",
            "owner_assigned_by_id",
            "owner_assigned_at",
          ])
          .where("session_key", "=", sessionKey)
          .limit(1),
      ).rows[0]
    : undefined;
  const owner = ownerRow ? readSqliteSessionOwner(ownerRow) : undefined;
  return {
    ...(owner ? { owner } : {}),
    ...(participants ?? readSqliteSessionParticipantProjection(database.db, sessionKey)),
  };
}

export function projectSessionEntryCacheMetadata(
  entry: SessionEntry,
  sideMetadata: SessionEntrySideMetadata,
): SessionEntry {
  const projected = { ...entry, ...sideMetadata };
  for (const field of ["owner", "participants", "participantCount"] as const) {
    if (sideMetadata[field] === undefined) {
      delete projected[field];
    }
  }
  return freezeJsonSnapshot(projected);
}

export function projectSessionEntryCacheUpdate(
  entryJson: string,
  sideMetadata: SessionEntrySideMetadata,
  snapshotEntry?: SessionEntry,
  snapshots?: readonly SessionEntrySnapshot[],
): SessionEntry | undefined {
  const parsedEntry = parseSessionEntryJson({ entry_json: entryJson }, "list");
  const entry = parsedEntry
    ? projectSessionEntryCacheMetadata(parsedEntry, sideMetadata)
    : undefined;
  return entry && snapshotEntry
    ? projectFullSessionEntryCacheUpdate(entry, snapshotEntry, snapshots)
    : entry;
}

export function projectFullSessionEntryCacheUpdate(
  entry: SessionEntry,
  snapshotEntry: SessionEntry,
  snapshots?: readonly SessionEntrySnapshot[],
): SessionEntry {
  const cold =
    snapshots !== undefined
      ? Object.fromEntries(snapshots.map(({ field, valueJson }) => [field, JSON.parse(valueJson)]))
      : structuredClone({
          ...(snapshotEntry.sessionDiffBaseline !== undefined
            ? { sessionDiffBaseline: snapshotEntry.sessionDiffBaseline }
            : {}),
          ...(snapshotEntry.skillsSnapshot !== undefined
            ? { skillsSnapshot: snapshotEntry.skillsSnapshot }
            : {}),
          ...(snapshotEntry.systemPromptReport !== undefined
            ? { systemPromptReport: snapshotEntry.systemPromptReport }
            : {}),
        });
  return freezeJsonSnapshot({ ...entry, ...cold });
}
