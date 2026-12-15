import { expressionBuilder, sql } from "kysely";
import {
  jsonNativeFieldsValid,
  jsonObjectFieldsForScan,
  jsonType,
} from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import {
  SQLITE_BYTE_PAGE_BYTES,
  SQLITE_BYTE_PAGE_ROWS,
  takeSqliteBytePage,
} from "../../infra/sqlite-byte-page.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { isPromptCacheRecoveryCandidate } from "../../sessions/prompt-cache-recovery.js";
import { isCronRunSessionKey, isSubagentSessionKey } from "../../sessions/session-key-utils.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import {
  withOpenClawAgentDatabaseReadOnly,
  type OpenClawAgentReadOnlyDatabase,
} from "../../state/openclaw-agent-db-readonly.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { cloneEnvWithPlatformSemantics } from "../config-env-vars.js";
import { isInternalSessionEffectsKey } from "./internal-session-key.js";
import { matchesPluginHostCleanupSession } from "./plugin-host-cleanup.js";
import { validateDeliveryCanonicalSessionEntry } from "./session-accessor.sqlite-entry-read.js";
import {
  cacheValidityTokensEqual,
  readSessionEntryCacheValidityToken,
} from "./session-accessor.sqlite-entry-revision.js";
import { hasSqliteSessionOwnerColumns } from "./session-accessor.sqlite-owner-projection.js";
import { projectSqliteSessionParticipantsBatch } from "./session-accessor.sqlite-participant-projection.js";
import { parseSessionEntryJson, selectSessionEntryRows } from "./session-accessor.sqlite-status.js";
import {
  admitCanonicalSqliteSessionRead,
  canonicalSessionInvalidSiblingError,
  hasCanonicalSessionValidationProjection,
  readWithCanonicalSessionReaderContinuation,
} from "./session-canonical-key.js";
import { matchesSessionEntryKey } from "./session-entry-key-selection.js";
import { captureSessionEntryReadSource } from "./session-entry-read-source.js";
import type {
  SessionEntryListWorkerInput,
  SessionEntryListWorkerResult,
} from "./session-entry-read.types.js";
import {
  attachSessionEntrySnapshots,
  sessionEntrySnapshotColumnsDefinition,
} from "./session-entry-snapshot-values.js";
import { LEGACY_SESSION_ENTRY_STATE_FIELDS } from "./session-entry-state-format.js";
import type { SessionEntrySnapshotRow } from "./session-entry-storage.types.js";

const RESTART_RECOVERY_ROW_BYTES = 64 * 1024;
const sessionEntryJson = expressionBuilder<DB, "session_nodes">().ref("entry_json");
const canonicalFields = {
  sessionId: true,
  updatedAt: true,
  delivery: true,
  groupId: true,
  room: true,
  groupChannel: true,
  pendingFinalDelivery: { kind: true, createdAt: true },
  status: true,
  provider: true,
  lastProvider: true,
  channel: true,
  lastChannel: true,
  ...Object.fromEntries(LEGACY_SESSION_ENTRY_STATE_FIELDS.map((key) => [key, true] as const)),
} as const;

type ListScope = SessionEntryListWorkerInput["scope"];
type ListPage = Omit<SessionEntryListWorkerResult, "kind" | "source" | "revision" | "unchanged">;
type DeferredSnapshots = Array<{
  summary: ListPage["entries"][number];
  row: SessionEntrySnapshotRow;
}>;

function cleanupCandidate(
  database: OpenClawAgentReadOnlyDatabase,
  cleanup: NonNullable<ListScope["cleanup"]>,
) {
  const paths = [
    ...cleanup.slotKeys.map((key) => [key]),
    ...(cleanup.mode === "promoted-slots"
      ? ["pluginExtensionSlotKeys"]
      : ["pluginExtensions", "pluginExtensionSlotKeys", "pluginNextTurnInjections"]
    ).map((field) => (cleanup.pluginId === undefined ? [field] : [field, cleanup.pluginId])),
  ];
  return /* kysely-allow-raw: Select plugin state presence without materializing any values. */ sql<boolean>`CASE WHEN ${jsonNativeFieldsValid(database.db, sessionEntryJson)} THEN
    (${sql.join(
      paths.map((path) => sql`${jsonType(database.db, sessionEntryJson, path)} IS NOT NULL`),
      sql` OR `,
    )}) ELSE true END`;
}

function readSessionEntryPage(
  database: OpenClawAgentReadOnlyDatabase,
  scope: ListScope,
  snapshots: DeferredSnapshots,
): ListPage {
  // Listings quarantine malformed rows by key; exact reads still report the bad key.
  const admission = admitCanonicalSqliteSessionRead(database);
  const invalidSessionKeys = new Set(admission.invalidSessionKeys);
  const db = getNodeSqliteKysely<DB>(database.db);
  const {
    activeSubagentCandidates,
    cleanup,
    cronRetention,
    expiredCronRuns,
    keySelection,
    promptCacheSince,
    restartRecovery,
  } = scope;
  const exactKeys =
    scope.sessionKeys ?? (keySelection?.kind === "exact" ? keySelection.keys : undefined);
  if (exactKeys) {
    const siblingError = canonicalSessionInvalidSiblingError(
      admission.invalidSessionKeys,
      exactKeys,
      admission.invalidSessionErrors,
    );
    if (siblingError) {
      throw siblingError;
    }
  }
  const after = scope.afterSessionKey ?? cronRetention?.afterSessionKey;
  const limit = Math.min(
    SQLITE_BYTE_PAGE_ROWS,
    Math.max(1, activeSubagentCandidates ?? cronRetention?.limit ?? SQLITE_BYTE_PAGE_ROWS),
  );
  const cron = cronRetention || expiredCronRuns;
  const filtered =
    exactKeys !== undefined ||
    scope.sessionId !== undefined ||
    scope.spawnedBy !== undefined ||
    cleanup !== undefined ||
    Boolean(cron);
  const preservePending = filtered || keySelection;
  const pending =
    preservePending && hasCanonicalSessionValidationProjection(database)
      ? db.selectFrom("session_canonical_validation_pending").select("session_key")
      : undefined;
  let candidates = db
    .selectFrom("session_nodes")
    .select(["session_key", "current_session_id", "updated_at"])
    .$if(activeSubagentCandidates !== undefined, (query) => query.select("created_via"))
    .orderBy("session_key")
    .limit(limit);
  if (after !== undefined) {
    candidates = candidates.where("session_key", ">", after);
  }
  if (activeSubagentCandidates !== undefined) {
    candidates = candidates.where("archived_at", "is", null);
  }
  if (filtered) {
    candidates = candidates.where((eb) =>
      eb.or([
        ...(exactKeys ? [eb("session_key", "in", sqliteStringSet(exactKeys))] : []),
        ...(scope.sessionId === undefined ? [] : [eb("current_session_id", "=", scope.sessionId)]),
        ...(scope.spawnedBy === undefined
          ? []
          : [eb("spawned_by", "=", scope.spawnedBy.trim().toWellFormed())]),
        ...(cleanup ? [cleanupCandidate(database, cleanup)] : []),
        ...(cron ? [eb("session_key", "like", "agent:%:cron:%:run:%")] : []),
        ...(pending ? [eb("session_key", "in", pending)] : []),
      ]),
    );
  }

  const identities = executeSqliteQuerySync(database.db, candidates).rows;
  const selected = identities.filter(
    ({ session_key: key, current_session_id: id, created_via }) => {
      if (isInternalSessionEffectsKey(key)) {
        return false;
      }
      if (activeSubagentCandidates !== undefined) {
        return isSubagentSessionKey(key) || created_via === "spawn";
      }
      if (cronRetention || expiredCronRuns) {
        return (
          isCronRunSessionKey(key) &&
          (!expiredCronRuns ||
            normalizeAgentId(parseAgentSessionKey(key)!.agentId) === expiredCronRuns.agentId)
        );
      }
      return (
        (!keySelection || matchesSessionEntryKey(key, keySelection)) &&
        (!cleanup || matchesPluginHostCleanupSession(key, { sessionId: id }, cleanup.sessionKey))
      );
    },
  );
  const fields = restartRecovery
    ? ({
        ...canonicalFields,
        archivedAt: true,
        lifecycleRevision: true,
        lifecycleRunId: true,
        lifecycleRestartScope: true,
        activeWriterRunId: true,
        resumeAfterRestart: { scope: true },
        mainRestartRecovery: { cycleId: true, tombstone: true },
      } as const)
    : promptCacheSince !== undefined
      ? ({
          ...canonicalFields,
          lastActivityAt: true,
          promptCacheKeepWarm: { lastPingAt: true },
        } as const)
      : cleanup || scope.fields
        ? {
            ...canonicalFields,
            ...Object.fromEntries((scope.fields ?? []).map((key) => [key, true] as const)),
          }
        : undefined;
  const full = !fields && (scope.projection !== "list" || cronRetention || expiredCronRuns);
  const fullKeys =
    full && expiredCronRuns
      ? selected
          .filter((row) => row.updated_at < expiredCronRuns.updatedBefore)
          .map((row) => row.session_key)
      : [];
  const rowProjection = full && !expiredCronRuns ? "full" : "list";
  const selectedKeys = new Set(selected.map((row) => row.session_key));
  const pendingKeys = pending
    ? new Set(
        executeSqliteQuerySync(
          database.db,
          pending.where(
            "session_key",
            "in",
            sqliteStringSet(identities.map((row) => row.session_key)),
          ),
        ).rows.map((row) => row.session_key),
      )
    : undefined;
  // A quarantined row is advanced over for pagination, but it must not be charged or
  // fetched as a readable payload: an oversized malformed row could otherwise fail the
  // page before the omission branch runs.
  const payloadKeys = identities.filter(
    ({ session_key: key }) =>
      !invalidSessionKeys.has(key) &&
      (selectedKeys.has(key) || (pendingKeys?.has(key) && !isInternalSessionEffectsKey(key))),
  );
  const payload = selectSessionEntryRows(
    database,
    rowProjection,
    fullKeys,
    fields ? jsonObjectFieldsForScan(database.db, sessionEntryJson, fields) : undefined,
  )
    .select(["current_session_id", "updated_at"])
    .where("session_key", "in", sqliteStringSet(payloadKeys.map((row) => row.session_key)));
  const byteColumns = [
    "entry_json",
    "session_key",
    "current_session_id",
    ...(hasSqliteSessionOwnerColumns(database.db)
      ? (["owner_actor_id", "owner_assigned_by_id"] as const)
      : []),
    ...(rowProjection === "full" || fullKeys.length > 0
      ? sessionEntrySnapshotColumnsDefinition.map(([, column]) => column)
      : []),
  ] as const;
  const includeParticipants =
    !fields &&
    scope.includeParticipants !== false &&
    tableExists(database.db, "session_participants");
  const sizes =
    payloadKeys.length === 0
      ? []
      : executeSqliteQuerySync(
          database.db,
          db
            .selectFrom(payload.as("page_rows"))
            .select("session_key")
            .select((eb) => {
              const bytes = byteColumns.map(
                (name) => sql`coalesce(octet_length(${eb.ref(name)}), 0)`,
              );
              if (includeParticipants) {
                bytes.push(/* kysely-allow-raw: Charge participant identity bytes and row overhead before projection. */ sql`(
                  select coalesce(sum(128 + octet_length(actor_id) + octet_length(identity_namespace) + octet_length(session_key)), 0)
                  from session_participants where session_participants.session_key = page_rows.session_key
                )`);
              }
              return /* kysely-allow-raw: Check the combined UTF-8 size before fetching a row's payload. */ sql<number>`${sql.join(
                bytes,
                sql` + `,
              )}`.as("bytes");
            })
            .orderBy("session_key"),
        ).rows;
  const { rows, deferred } = takeSqliteBytePage(
    sizes,
    () => new Error("Session listing metadata exceeds its worker row byte budget"),
    restartRecovery ? RESTART_RECOVERY_ROW_BYTES : SQLITE_BYTE_PAGE_BYTES,
  );
  const accepted = rows.map((row) => row.session_key);

  const entries: ListPage["entries"] = [];
  const promptCacheKeys: string[] = [];
  let nextCronRunUpdatedAt: number | null = null;
  const exact = exactKeys ? new Set(exactKeys) : undefined;
  const fullSet = new Set(fullKeys);
  if (accepted.length > 0) {
    for (const row of executeSqliteQuerySync(
      database.db,
      payload.where("session_key", "in", sqliteStringSet(accepted)).orderBy("session_key"),
    ).rows) {
      const withSnapshots = rowProjection === "full" || fullSet.has(row.session_key);
      const entry = parseSessionEntryJson(row, "list", withSnapshots);
      if (!entry) {
        continue;
      }
      validateDeliveryCanonicalSessionEntry(row.session_key, entry);
      if (
        !selectedKeys.has(row.session_key) ||
        ((exact || scope.sessionId !== undefined) &&
          !exact?.has(row.session_key) &&
          entry.sessionId !== scope.sessionId) ||
        (scope.spawnedBy !== undefined && entry.spawnedBy !== scope.spawnedBy)
      ) {
        continue;
      }
      if (expiredCronRuns) {
        nextCronRunUpdatedAt = Math.min(nextCronRunUpdatedAt ?? entry.updatedAt, entry.updatedAt);
        if (!fullSet.has(row.session_key)) {
          continue;
        }
      }
      if (promptCacheSince !== undefined) {
        if (isPromptCacheRecoveryCandidate(row.session_key, entry, promptCacheSince)) {
          promptCacheKeys.push(row.session_key);
        }
        continue;
      }
      const summary = {
        sessionKey: row.session_key,
        entry: cleanup ? { sessionId: entry.sessionId, updatedAt: entry.updatedAt } : entry,
      };
      entries.push(summary);
      if (withSnapshots) {
        snapshots.push({ summary, row });
      }
    }
  }
  if (includeParticipants && entries.length > 0) {
    const projected = projectSqliteSessionParticipantsBatch(
      database.db,
      new Map(entries.map(({ sessionKey, entry }) => [sessionKey, entry])),
    );
    for (const summary of entries) {
      summary.entry = projected.get(summary.sessionKey)!;
    }
  }
  // Diagnostics stay inside the page contract: report only quarantined keys this page's
  // cursor window passed, and let the listing owner merge pages. Repeating the store-wide
  // inventory on every page would transfer the same unbudgeted set for large stores.
  const pageInvalidSessionKeys = identities
    .map(({ session_key }) => session_key)
    .filter((key) => invalidSessionKeys.has(key));
  return {
    entries,
    nextSessionKey: deferred
      ? accepted.at(-1)
      : identities.length === limit
        ? identities.at(-1)?.session_key
        : undefined,
    ...(promptCacheSince === undefined ? {} : { promptCacheKeys }),
    ...(expiredCronRuns ? { nextCronRunUpdatedAt } : {}),
    ...(pageInvalidSessionKeys.length > 0 ? { invalidSessionKeys: pageInvalidSessionKeys } : {}),
  };
}

export function readSessionEntryList(
  request: SessionEntryListWorkerInput,
): Omit<SessionEntryListWorkerResult, "kind"> {
  const scope = {
    ...request.scope,
    env: cloneEnvWithPlatformSemantics(request.scope.env ?? process.env),
  };
  const snapshots: DeferredSnapshots = [];
  const result = withOpenClawAgentDatabaseReadOnly(
    (database) =>
      readWithCanonicalSessionReaderContinuation(database, request.continuation, () => {
        const source = captureSessionEntryReadSource(database, request.expectedIdentity);
        const reusable =
          scope.projection === "list" &&
          scope.includeParticipants === false &&
          scope.fields === undefined &&
          scope.sessionKeys === undefined &&
          scope.keySelection === undefined &&
          scope.sessionId === undefined &&
          scope.spawnedBy === undefined &&
          !scope.restartRecovery &&
          !scope.cleanup &&
          !scope.cronRetention &&
          !scope.expiredCronRuns &&
          scope.promptCacheSince === undefined &&
          scope.readConsistency !== "latest";
        const current = reusable ? readSessionEntryCacheValidityToken(database.db) : undefined;
        const revision =
          current?.siblingWriteRevision === undefined
            ? undefined
            : JSON.stringify([
                readOpenClawAgentDatabaseIdentity(database).incarnation,
                current.siblingWriteRevision,
                current.sessionNodesGeneration,
                current.schemaVersion,
              ]);
        if (
          scope.afterSessionKey === undefined &&
          revision !== undefined &&
          request.ifRevision === revision
        ) {
          return { entries: [], source, revision, unchanged: true as const };
        }
        const page = runSqliteReadSnapshotSync(database.db, () =>
          readSessionEntryPage(database, scope, snapshots),
        );
        return {
          ...page,
          source,
          revision:
            current &&
            cacheValidityTokensEqual(current, readSessionEntryCacheValidityToken(database.db))
              ? revision
              : undefined,
        };
      }),
    { ...request.database, env: scope.env },
  );
  if (!result.found && request.expectedIdentity?.key.startsWith("file:")) {
    throw new Error("Session listing lost its captured physical owner");
  }
  for (const { summary, row } of snapshots) {
    attachSessionEntrySnapshots(summary.entry, row);
  }
  return result.found ? result.value : { entries: [] };
}
