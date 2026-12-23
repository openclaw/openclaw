import { executeSqliteQuerySync, sqliteStringSet } from "../../infra/kysely-sync.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { isInternalSessionEffectsKey } from "./internal-session-key.js";
import {
  listTranscriptArchiveIdentitiesFromDatabase,
  listTranscriptArchivesFromDatabase,
} from "./session-accessor.sqlite-archive-metadata.js";
import type {
  SessionTranscriptInstance,
  SessionTranscriptInstanceListOptions,
} from "./session-accessor.sqlite-contract.js";
import { listSqliteSessionEntriesFromDatabase } from "./session-accessor.sqlite-entry-list.read.js";
import {
  prepareExactSessionEntryRowReads,
  readExactSessionEntryRowValidated,
} from "./session-accessor.sqlite-entry-read.js";
import {
  getSessionKysely,
  resolveSqliteReadScope,
  resolveSqliteScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import type { SessionEntryListScope } from "./session-accessor.types.js";
import {
  assertCanonicalSqliteSessionKeysCurrent,
  readWithCanonicalSessionReaderContinuation,
  type CanonicalSessionReaderContinuation,
} from "./session-canonical-key.js";
import type { SessionEntryProjection } from "./session-entry-snapshot-values.js";
import type {
  SessionArchiveIdentityScope,
  SessionArchiveInventoryScope,
} from "./session-transcript-inventory.types.js";
import type { SessionEntry } from "./types.js";

export function listSessionTranscriptInstances(
  scope: Omit<SessionEntryListScope, "sessionKeys"> = {},
  options: SessionTranscriptInstanceListOptions = {},
  continuation?: CanonicalSessionReaderContinuation,
): SessionTranscriptInstance[] {
  const resolved = resolveSqliteScope({ ...scope, sessionKey: "" });
  const result = withOpenClawAgentDatabaseReadOnly(
    (database) =>
      readWithCanonicalSessionReaderContinuation(database, continuation, () => {
        const currentEntries =
          options.sessionId !== undefined || options.sessionIds !== undefined
            ? undefined
            : new Map(
                listSqliteSessionEntriesFromDatabase(database, resolved, {
                  ...scope,
                  clone: false,
                }).map(({ sessionKey, entry }) => [sessionKey, entry]),
              );
        return listTranscriptInstancesFromDatabase({
          currentEntries,
          database,
          options,
          entryProjection: scope.projection,
          includeParticipants: scope.includeParticipants,
        });
      }),
    toDatabaseOptions(resolved),
  );
  return result.found ? result.value : [];
}

function listTranscriptInstancesFromDatabase(params: {
  currentEntries?: Pick<ReadonlyMap<string, SessionEntry>, "get">;
  database: Pick<OpenClawAgentDatabase, "agentId" | "db">;
  options: SessionTranscriptInstanceListOptions;
  entryProjection?: SessionEntryProjection;
  includeParticipants?: boolean;
}): SessionTranscriptInstance[] {
  if (!params.currentEntries && params.options.sessionIds !== undefined) {
    assertCanonicalSqliteSessionKeysCurrent(params.database);
  }
  const db = getSessionKysely(params.database.db);
  let query = db
    .selectFrom("session_windows")
    .select([
      "session_id",
      "session_key",
      "previous_session_id",
      "created_at",
      "updated_at",
      "channel",
      "account_id",
      "transcript_updated_at",
      "session_entry_provenance",
      "acp_owned",
      "plugin_owner_id",
      "hook_external_content_source",
      "parent_session_key",
      "spawned_by",
      "chat_type",
    ]);
  if (!params.options.includeAllWindows) {
    query = query.where("transcript_updated_at", "is not", null);
  }
  if (params.options.sessionId !== undefined) {
    query = query.where("session_id", "=", params.options.sessionId);
  }
  if (params.options.sessionIds !== undefined) {
    query = query.where("session_id", "in", sqliteStringSet(params.options.sessionIds));
  }
  const rows = executeSqliteQuerySync(
    params.database.db,
    query
      .orderBy("transcript_updated_at", (order) => order.desc().nullsLast())
      .orderBy("session_id", "asc"),
  ).rows;
  const readRow =
    !params.currentEntries && params.options.sessionIds !== undefined && rows.length > 0
      ? prepareExactSessionEntryRowReads(
          params.database,
          [...new Set(rows.map((row) => row.session_key))],
          params.entryProjection,
          "canonical",
          { projectParticipants: params.includeParticipants === false ? false : undefined },
        )
      : undefined;
  const currentEntries = params.currentEntries ?? {
    get: (sessionKey: string) =>
      (readRow
        ? readRow(sessionKey)
        : readExactSessionEntryRowValidated(params.database, sessionKey, params.entryProjection)
      )?.entry,
  };
  return rows
    .map((row): SessionTranscriptInstance | undefined => {
      if (!params.options.includeAllWindows && isInternalSessionEffectsKey(row.session_key)) {
        return undefined;
      }
      const updatedAtMs = row.transcript_updated_at ?? row.updated_at;
      const current = currentEntries.get(row.session_key);
      const currentIsExact = current?.sessionId === row.session_id;
      const provenanceKnown = row.session_entry_provenance === 1;
      const hookExternalContentSource =
        row.hook_external_content_source === "gmail" ||
        row.hook_external_content_source === "webhook"
          ? row.hook_external_content_source
          : undefined;
      const chatType =
        row.chat_type === "direct" || row.chat_type === "group" || row.chat_type === "channel"
          ? row.chat_type
          : undefined;
      const exactHookSource =
        (currentIsExact ? current?.hookExternalContentSource : undefined) ??
        (provenanceKnown && hookExternalContentSource === "gmail" ? "gmail" : null);
      const entry: SessionEntry = {
        ...(currentIsExact && current ? structuredClone(current) : {}),
        sessionId: row.session_id,
        updatedAt: updatedAtMs,
        ...(row.previous_session_id ? { previousSessionId: row.previous_session_id } : {}),
        ...(row.parent_session_key ? { parentSessionKey: row.parent_session_key } : {}),
        ...(row.spawned_by ? { spawnedBy: row.spawned_by, spawnDepth: 1 } : {}),
        ...(chatType ? { chatType } : {}),
        ...(provenanceKnown && row.plugin_owner_id ? { pluginOwnerId: row.plugin_owner_id } : {}),
        ...(provenanceKnown && hookExternalContentSource ? { hookExternalContentSource } : {}),
      };
      return {
        agentId: resolveAgentIdFromSessionKey(row.session_key, params.database.agentId),
        acpOwned: row.acp_owned === 1 || Boolean(currentIsExact && current?.acp),
        entry,
        provenanceKnown,
        sessionId: row.session_id,
        sessionKey: row.session_key,
        updatedAtMs,
        sourceMetadata: {
          createdAt: row.created_at,
          channel: row.channel,
          accountId: row.account_id,
          chatType: chatType ?? null,
          hookExternalContentSource: exactHookSource,
        },
      };
    })
    .filter((entry): entry is SessionTranscriptInstance => entry !== undefined);
}

/** @deprecated Main-thread callers must await listSessionTranscriptArchivesInWorker. */
export function listSessionTranscriptArchivesReadOnly(scope: SessionArchiveInventoryScope) {
  const selectors = [...new Set(scope.sessionIds ?? [])];
  const archiveNames = [...new Set(scope.archiveNames ?? [])];
  if (selectors.length === 0 && archiveNames.length === 0) {
    return [];
  }
  return readArchiveInventory(scope, (database, logicalAgentId) =>
    listTranscriptArchivesFromDatabase(database, logicalAgentId, selectors, archiveNames),
  );
}
export function listSessionTranscriptArchiveIdentitiesReadOnly(scope: SessionArchiveIdentityScope) {
  const archiveNames = [...new Set(scope.archiveNames ?? [])];
  if (archiveNames.length === 0) {
    return [];
  }
  return readArchiveInventory(scope, (database, logicalAgentId) =>
    listTranscriptArchiveIdentitiesFromDatabase(database, archiveNames, logicalAgentId),
  );
}
function readArchiveInventory<T>(
  scope: SessionArchiveIdentityScope,
  read: (
    database: Pick<OpenClawAgentDatabase, "agentId" | "db">,
    logicalAgentId: string | undefined,
  ) => T[],
): T[] {
  const resolved = resolveSqliteReadScope(scope);
  const result = withOpenClawAgentDatabaseReadOnly(
    (database) => read(database, scope.includeAllAgents ? undefined : resolved.agentId),
    toDatabaseOptions(resolved),
  );
  return result.found ? result.value : [];
}
