import type { WorkerTaskControl } from "@openclaw/worker-runtime/worker";
import { expressionBuilder, sql } from "kysely";
import {
  jsonExtractText,
  jsonNativeFieldsValid,
  jsonObjectFieldsForScan,
  jsonType,
} from "../../infra/database-engine/json-values.js";
import {
  beginOwnedReadSnapshot,
  runOwnedReadSnapshotSync,
} from "../../infra/database-engine/owned-read-snapshot.js";
import {
  executeSqliteQuerySync,
  iterateSqliteQuerySync,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import {
  SQLITE_BYTE_PAGE_BYTES,
  SQLITE_BYTE_PAGE_ROWS,
  takeSqliteBytePage,
} from "../../infra/sqlite-byte-page.js";
import {
  readSqliteDatabaseWriteRevision,
  readSqliteDatabaseWriteTokenForPath,
} from "../../infra/sqlite-database-admission.js";
import { readSqliteTextEncoding } from "../../infra/sqlite-schema-admission.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { isPromptCacheRecoveryCandidate } from "../../sessions/prompt-cache-recovery.js";
import {
  isCronRunSessionKey,
  isSubagentSessionKey,
  normalizeSessionKeyPreservingOpaquePeerIds,
} from "../../sessions/session-key-utils.js";
import {
  assertOpenClawAgentDatabaseIdentity,
  readOpenClawAgentDatabaseIdentity,
} from "../../state/openclaw-agent-db-identity.js";
import {
  retainOpenClawAgentDatabaseReadOnly,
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
  assertCanonicalSqliteSessionKeysCurrent,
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
  projectSessionRowEntry,
  sessionEntrySnapshotColumnsDefinition,
} from "./session-entry-snapshot-values.js";
import { LEGACY_SESSION_ENTRY_STATE_FIELDS } from "./session-entry-state-format.js";
import type { SessionEntrySnapshotRow } from "./session-entry-storage.types.js";
import type {
  SessionStoreProjectionWorkerInput,
  SessionStoreProjectionWorkerResult,
} from "./session-store-projection.types.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";

const RESTART_RECOVERY_ROW_BYTES = 64 * 1024;
const RESTART_RECOVERY_MARKER_BYTES = 8 * 1024;
const sessionNodeExpression = expressionBuilder<DB, "session_nodes">();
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
  const present = /* kysely-allow-raw: Select plugin state presence without materializing any values. */ sql<boolean>`CASE WHEN ${jsonNativeFieldsValid(database.db, sessionEntryJson)} THEN
    (${sql.join(
      paths.map((path) => sql`${jsonType(database.db, sessionEntryJson, path)} IS NOT NULL`),
      sql` OR `,
    )}) ELSE true END`;
  const key = normalizeSessionKeyPreservingOpaquePeerIds(cleanup.sessionKey);
  if (!key || isPostgresSqlConnection(database.db)) {
    return present;
  }

  const target = cleanup.sessionKey?.trim().toLowerCase();
  const ids: string[] = [];
  const db = getTranscriptKysely<DB>(database.db);
  const distinctIds = db.selectFrom("session_nodes").select("current_session_id").distinct();
  let query = distinctIds;
  if (target?.startsWith("agent:") && readSqliteTextEncoding(database.db) === "UTF-8") {
    const paddedIds = distinctIds
      .where("current_session_id", "<", "!")
      .unionAll(distinctIds.where("current_session_id", ">=", "\u0080"));
    query = paddedIds;
    for (const first of ["A", "a"]) {
      for (const [start, end] of [
        ["G", "H"],
        ["g", "h"],
      ] as const) {
        query = query.unionAll(
          distinctIds
            .where("current_session_id", ">=", first + start)
            .where("current_session_id", "<", first + end),
        );
      }
    }
  }
  for (const { current_session_id: id } of iterateSqliteQuerySync(database.db, query)) {
    if (id.trim().toLowerCase() === target) {
      if (ids.length === SQLITE_BYTE_PAGE_ROWS) {
        return present;
      }
      ids.push(id);
    }
  }
  if (ids.length === 0) {
    return sessionNodeExpression("session_key", "=", key).and(present);
  }
  const keys = db
    .selectNoFrom((eb) => eb.val(key).as("session_key"))
    .unionAll(
      db
        .selectFrom("session_nodes")
        .select("session_key")
        .where("current_session_id", "in", sqliteStringSet(ids)),
    );
  return sessionNodeExpression("session_key", "in", keys).and(present);
}

// Superset of the restart discovery predicate: a stored resume marker, main
// restart recovery, or a recorded run with no status. Member presence is
// insensitive to duplicate labels; the caller applies the exact predicate to
// the decoded entry. Rows the engine cannot decode stay candidates.
function restartRecoveryCandidate(database: OpenClawAgentReadOnlyDatabase) {
  const present = (field: string) =>
    sql`${jsonType(database.db, sessionEntryJson, [field])} IS NOT NULL`;
  return /* kysely-allow-raw: Select restart candidates by member presence without materializing values. */ sql<boolean>`CASE WHEN ${jsonNativeFieldsValid(database.db, sessionEntryJson)} THEN
    (${present("resumeAfterRestart")} OR ${present("mainRestartRecovery")}
      OR (${present("lifecycleRunId")} AND NOT ${present("status")})) ELSE true END`;
}

function readSessionEntryPage(
  database: OpenClawAgentReadOnlyDatabase,
  scope: ListScope,
  snapshots: DeferredSnapshots,
  allowOversizedRow = false,
  unseededKeys?: Set<string>,
): ListPage {
  const db = getTranscriptKysely<DB>(database.db);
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
    restartRecovery !== undefined ||
    Boolean(cron);
  const preservePending = filtered || keySelection;
  const pending =
    preservePending && hasCanonicalSessionValidationProjection(database)
      ? db.selectFrom("session_canonical_validation_pending").select("session_key")
      : undefined;
  let candidates = db
    .selectFrom("session_nodes")
    .select(["session_key", "current_session_id", "updated_at"])
    .$if(activeSubagentCandidates !== undefined, (query) =>
      query.select(["created_via", "parent_session_key"]),
    )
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
        ...(restartRecovery
          ? [
              eb("session_key", "in", sqliteStringSet(restartRecovery.sessionKeys)),
              restartRecoveryCandidate(database),
            ]
          : []),
        ...(cron ? [eb("session_key", "like", "agent:%:cron:%:run:%")] : []),
        ...(pending ? [eb("session_key", "in", pending)] : []),
      ]),
    );
  }

  const identities = executeSqliteQuerySync(database.db, candidates).rows;
  const selected = identities.filter(
    ({ session_key: key, current_session_id: id, created_via, parent_session_key }) => {
      if (isInternalSessionEffectsKey(key)) {
        unseededKeys?.add(key);
        return false;
      }
      if (activeSubagentCandidates !== undefined) {
        return (
          isSubagentSessionKey(key) ||
          created_via === "spawn" ||
          (created_via === "operator" && Boolean(parent_session_key))
        );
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
  const recoveryFields = restartRecovery
    ? ({
        ...canonicalFields,
        archivedAt: true,
        acp: { state: true },
        modelSelectionLocked: true,
        createdVia: true,
        $sidebarParentKey: true,
        $reportsToParent: true,
        incognito: true,
        lifecycleRevision: true,
        lifecycleRunId: true,
        lifecycleRestartScope: true,
        activeWriterRunId: true,
        lastRunId: true,
        endedAt: true,
        resumeAfterRestart: {
          scope: true,
          sourceRunId: true,
          directChat: true,
          admittedSource: { kind: true, snapshot: { sourceIngress: true } },
          operatorSource: { kind: true, snapshot: { sourceIngress: true } },
          memoryImport: { kind: true },
        },
        mainRestartRecovery: { cycleId: true, tombstone: true },
      } as const)
    : undefined;
  const fields =
    recoveryFields ??
    (promptCacheSince !== undefined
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
        : undefined);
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
  const payloadKeys = identities.filter(
    ({ session_key: key }) =>
      selectedKeys.has(key) || (pendingKeys?.has(key) && !isInternalSessionEffectsKey(key)),
  );
  const project = (projectedFields: NonNullable<typeof fields>) =>
    jsonObjectFieldsForScan(database.db, sessionEntryJson, projectedFields);
  const projectedEntry = recoveryFields
    ? sessionNodeExpression
        .case()
        .when(
          sessionNodeExpression
            .case()
            .when(jsonNativeFieldsValid(database.db, sessionEntryJson))
            .then(
              sessionNodeExpression.fn<number>("octet_length", [
                jsonExtractText(database.db, sessionEntryJson, "resumeAfterRestart"),
              ]),
            )
            .end(),
          ">",
          RESTART_RECOVERY_MARKER_BYTES,
        )
        .then(project(recoveryFields))
        .else(
          jsonObjectFieldsForScan(database.db, sessionEntryJson, {
            ...recoveryFields,
            resumeAfterRestart: true,
          }),
        )
        .end()
    : fields && project(fields);
  const payload = selectSessionEntryRows(database, rowProjection, fullKeys, projectedEntry)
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
  const { rows, deferred } =
    allowOversizedRow && (sizes[0]?.bytes ?? 0) > SQLITE_BYTE_PAGE_BYTES
      ? { rows: sizes.slice(0, 1), deferred: sizes.length > 1 }
      : takeSqliteBytePage(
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
        unseededKeys?.add(row.session_key);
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
  return {
    entries,
    nextSessionKey: deferred
      ? accepted.at(-1)
      : identities.length === limit
        ? identities.at(-1)?.session_key
        : undefined,
    ...(promptCacheSince === undefined ? {} : { promptCacheKeys }),
    ...(expiredCronRuns ? { nextCronRunUpdatedAt } : {}),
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
        const page = runOwnedReadSnapshotSync(database.db, () => {
          assertCanonicalSqliteSessionKeysCurrent(database);
          return readSessionEntryPage(database, scope, snapshots);
        });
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

export function readSessionStoreProjection(
  request: SessionStoreProjectionWorkerInput,
  sendPage: (entries: ListPage["entries"]) => Promise<void>,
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
      const settledRevision = isPostgresSqlConnection(database.db)
        ? undefined
        : readSqliteDatabaseWriteRevision(database.db, { requireSettled: true });
      const writeToken =
        settledRevision === undefined ? undefined : readSqliteDatabaseWriteTokenForPath(filename);
      const unseededKeys = writeToken === undefined ? undefined : new Set<string>();
      const snapshot = beginOwnedReadSnapshot(database.db);
      let success = false;
      try {
        control.throwIfCancelled();
        assertCanonicalSqliteSessionKeysCurrent(database);
        const scope: ListScope = {
          agentId,
          storePath: path,
          env,
          projection: "list",
          includeParticipants: false,
        };
        do {
          control.throwIfCancelled();
          const page = readSessionEntryPage(database, scope, [], true, unseededKeys);
          if (page.entries.length) {
            for (const summary of page.entries) {
              summary.entry = projectSessionRowEntry(summary.entry);
            }
            await sendPage(page.entries);
          }
          scope.afterSessionKey = page.nextSessionKey;
        } while (scope.afterSessionKey !== undefined);
        claim.assertCurrent();
        success = true;
      } finally {
        snapshot.close(success);
      }
      return {
        kind: "session-store-projection",
        source: { identity, birthtime, filename },
        ...(unseededKeys &&
        writeToken !== undefined &&
        settledRevision ===
          readSqliteDatabaseWriteRevision(database.db, { requireSettled: true }) &&
        writeToken === readSqliteDatabaseWriteTokenForPath(filename)
          ? { membership: { writeToken, unseededKeys: [...unseededKeys] } }
          : {}),
      };
    } finally {
      claim.release();
    }
  });
}
