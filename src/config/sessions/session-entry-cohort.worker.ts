import { hasAgentAuthProfileSourceInDatabase } from "../../agents/auth-profiles/sqlite-json.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { runSqliteReadOperationSync } from "../../infra/sqlite-schema-facts.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import {
  assertOpenClawAgentDatabaseIdentity,
  readOpenClawAgentDatabaseIdentity,
} from "../../state/openclaw-agent-db-identity.js";
import {
  withOpenClawAgentDatabaseReadOnly,
  type OpenClawAgentReadOnlyDatabase,
} from "../../state/openclaw-agent-db-readonly.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { resolveSessionLifecycleTimestampsWithHeader } from "./lifecycle-timestamps.js";
import type { SessionColdArchive } from "./session-accessor.sqlite-archive-types.js";
import { readExactSessionEntryFactsInDatabase } from "./session-accessor.sqlite-entry-facts.worker.js";
import { readSessionKeyBySessionIdInDatabase } from "./session-accessor.sqlite-entry-read.js";
import { admitCanonicalSqliteSessionRead } from "./session-canonical-key.js";
import { sessionColdArchiveMetadataColumns } from "./session-cold-storage-state.js";
import { SessionEntryChangedDuringReadError } from "./session-entry-read-errors.js";
import type {
  SessionEntryCohortRequest,
  SessionEntryCohortResult,
  SessionExactEntriesWorkerInput,
  SessionExactEntriesWorkerResult,
} from "./session-entry-read.types.js";
import { readSessionTranscriptAnchorFactsInDatabase } from "./session-transcript-anchor-read.kernel.js";
import { MAX_SESSION_ROW_FACTS_KEYS } from "./session-transcript-worker.types.js";

/** The entry cohort bounds this selection and owns its fresh snapshot. */
function readSessionColdTranscripts(
  db: EngineConnection,
  sessionIds: readonly string[],
): Array<Omit<SessionColdArchive, "archive_blob">> {
  if (sessionIds.length === 0) {
    return [];
  }
  return executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<DB>(db)
      .selectFrom("session_transcript_cold_archives")
      .select(sessionColdArchiveMetadataColumns)
      .where("session_id", "in", sqliteStringSet(sessionIds)),
  ).rows;
}

/** Captured cohorts retain their native handle and snapshot; standalone reads keep admission. */
export function createSessionEntryReadScope(capturedDatabase?: OpenClawAgentReadOnlyDatabase) {
  return {
    assertCanonicalRead: (
      database: OpenClawAgentReadOnlyDatabase,
      expectedIdentity: SessionExactEntriesWorkerInput["expectedIdentity"],
    ) => {
      if (expectedIdentity) {
        assertOpenClawAgentDatabaseIdentity(database, expectedIdentity);
      }
      // Selected rows validate their own canonical bytes; unrelated malformed rows stay
      // quarantined so one session cannot refuse this cohort. Healthy admission still
      // publishes the reader proof used by retained continuations.
      if (!capturedDatabase) {
        admitCanonicalSqliteSessionRead(database);
      }
    },
    readDatabase: <T>(
      read: (database: OpenClawAgentReadOnlyDatabase) => T,
      options: Parameters<typeof withOpenClawAgentDatabaseReadOnly>[1],
    ) =>
      capturedDatabase
        ? { found: true as const, value: read(capturedDatabase) }
        : withOpenClawAgentDatabaseReadOnly(read, options),
    snapshot: <T>(database: OpenClawAgentReadOnlyDatabase, read: () => T) =>
      capturedDatabase?.db === database.db && database.db.isTransaction
        ? read()
        : runSqliteReadSnapshotSync(database.db, read),
  };
}

/** One bounded snapshot on the supplied owner; no locator resolution or connection admission. */
export function readSessionEntryCohort(
  database: OpenClawAgentReadOnlyDatabase,
  input: SessionEntryCohortRequest,
  readEntries: (request: SessionExactEntriesWorkerInput) => SessionExactEntriesWorkerResult,
): SessionEntryCohortResult {
  const {
    expected,
    transcript,
    runtimeTarget,
    includeAuthProfileSource,
    includeColdMetadata,
    ...selection
  } = input;
  const count =
    input.sessionKeys.length +
    (input.replyInitializationSessionKey ? 1 : 0) +
    (transcript?.entryIds.length ?? 0) +
    (runtimeTarget ? 1 : 0);
  if (
    count > MAX_SESSION_ROW_FACTS_KEYS ||
    (expected?.sessions.length ?? 0) > MAX_SESSION_ROW_FACTS_KEYS
  ) {
    throw new Error(
      `Session entry cohorts support at most ${MAX_SESSION_ROW_FACTS_KEYS} selected facts`,
    );
  }
  if (runtimeTarget && !input.sessionKeys.includes(runtimeTarget.sessionKey)) {
    throw new Error("Session runtime target must belong to its entry cohort");
  }
  const source = readOpenClawAgentDatabaseIdentity(database);
  if (typeof source.identity !== "string") {
    throw new Error("Session entry cohort requires its admitted durable owner");
  }
  const identity = source.identity;
  const requiresSnapshot = Boolean(
    transcript ||
    includeAuthProfileSource ||
    includeColdMetadata ||
    input.replyInitializationSessionKey,
  );
  if (expected && source.incarnation !== expected.incarnation) {
    throw new SessionEntryChangedDuringReadError();
  }
  // This synchronous read stays on its admitted handle; replacement is checked at admission.
  const read = (): SessionEntryCohortResult => {
    const sharedHeader =
      transcript?.includeHeader && transcript.sessionKey === input.lifecycleSessionKey;
    const result: SessionExactEntriesWorkerResult =
      requiresSnapshot || input.lifecycleSessionKey
        ? readEntries({
            ...selection,
            kind: "session-exact-entries",
            database: { agentId: database.agentId, path: database.path },
            env: {},
            projection: "full",
            includeAuthorization: true,
            ...(sharedHeader ? { lifecycleSessionKey: undefined } : {}),
          })
        : {
            kind: "session-exact-entries",
            ...readExactSessionEntryFactsInDatabase(
              database,
              input.sessionKeys,
              input.snapshotFields ?? "full",
            ),
            lifecycleTimestamps: {},
          };
    for (const selected of expected?.sessions ?? []) {
      const entry = result.entries.find(
        ({ sessionKey }) => sessionKey === selected.sessionKey,
      )?.entry;
      if (
        !entry ||
        entry.sessionId !== selected.sessionId ||
        entry.lifecycleRevision !== selected.lifecycleRevision
      ) {
        throw new SessionEntryChangedDuringReadError();
      }
    }
    const entry =
      transcript &&
      result.entries.find(({ sessionKey }) => sessionKey === transcript.sessionKey)?.entry;
    const transcriptFacts =
      transcript && entry
        ? readSessionTranscriptAnchorFactsInDatabase(
            database,
            {
              agentId: transcript.agentId ?? database.agentId,
              path: database.path,
              sessionKey: transcript.sessionKey,
              sessionId: entry.sessionId,
            },
            { ...transcript, entryIds: [...new Set(transcript.entryIds)] },
            undefined,
            undefined,
            entry,
          )
        : { anchors: [] };
    const authProfileSource = includeAuthProfileSource
      ? hasAgentAuthProfileSourceInDatabase(database.db)
      : undefined;
    // A historical target may observe a newer key; live run admission owns the effect.
    const preparedRuntimeTarget = runtimeTarget && {
      ...runtimeTarget,
      sessionKey:
        result.entries.find(
          ({ entry: selectedEntry }) => selectedEntry.sessionId === runtimeTarget.sessionId,
        )?.sessionKey ??
        readSessionKeyBySessionIdInDatabase(database, runtimeTarget.sessionId) ??
        runtimeTarget.sessionKey,
      storePath: database.path,
    };
    return {
      ...result,
      ...(preparedRuntimeTarget ? { runtimeTarget: preparedRuntimeTarget } : {}),
      ...(includeColdMetadata
        ? {
            coldArchives: readSessionColdTranscripts(
              database.db,
              result.entries.map(({ entry: selectedEntry }) => selectedEntry.sessionId),
            ),
          }
        : {}),
      source: {
        agentId: database.agentId,
        path: database.path,
        databaseIdentity: identity,
        databaseBirthtime: source.birthtime,
      },
      databaseIdentity: { ...source, identity },
      ...(sharedHeader
        ? {
            lifecycleTimestamps: resolveSessionLifecycleTimestampsWithHeader({
              entry,
              agentId: database.agentId,
              sessionKey: input.lifecycleSessionKey,
              readHeader: () => transcriptFacts.header,
            }),
          }
        : {}),
      ...(transcript ? { transcript: transcriptFacts } : {}),
      ...(includeAuthProfileSource ? { authProfileSource } : {}),
    };
  };
  // A single statement owns simple facts; richer cohorts retain one shared snapshot.
  return database.db.isTransaction || !requiresSnapshot
    ? runSqliteReadOperationSync(database.db, read)
    : runSqliteReadSnapshotSync(database.db, read);
}

/** Standalone data reads retain their original canonical kernel without a cohort transaction. */
export function readSessionEntryDataInDatabase(
  database: OpenClawAgentReadOnlyDatabase,
  sessionKey: string,
): SessionEntryCohortResult {
  const source = readOpenClawAgentDatabaseIdentity(database);
  const identity = source.identity;
  if (typeof identity !== "string") {
    throw new Error("Session entry read requires its admitted durable owner");
  }
  const facts = readExactSessionEntryFactsInDatabase(database, [sessionKey]);
  return {
    kind: "session-exact-entries",
    source: {
      agentId: database.agentId,
      path: database.path,
      databaseIdentity: identity,
      databaseBirthtime: source.birthtime,
    },
    databaseIdentity: { ...source, identity },
    ...facts,
    lifecycleTimestamps: {},
  };
}
