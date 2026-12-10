import { expectDefined } from "@openclaw/normalization-core";
import { ok } from "@openclaw/normalization-core/result";
import { readSessionRowTranscriptFieldsInDatabase } from "../../gateway/session-row-transcript-backfill.worker.js";
import {
  EMPTY_SESSION_ROW_TRANSCRIPT_PROJECTION,
  needsSessionRowFallbackTitle,
  readStoredSessionRowTranscriptProjection,
} from "../../gateway/session-row-transcript-preview.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import { sqlPublicationAnchor } from "../../infra/sql-connection.js";
import { withSqlitePostCommitPublications } from "../../infra/sqlite-post-commit.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import {
  assertExistingDatabaseIdentity,
  readDatabasePathIdentitySync,
} from "../../infra/sqlite-worker-identity.js";
import { withArtifactPreservingStateReads } from "../../state/artifact-preserving-state-reads.js";
import {
  assertOpenClawAgentDatabaseIdentity,
  isOpenClawAgentDatabasePathCurrent,
  readOpenClawAgentDatabaseIdentity,
} from "../../state/openclaw-agent-db-identity.js";
import { withFreshOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly-open.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import type { OpenClawAgentReadOnlyDatabase } from "../../state/openclaw-agent-db-readonly.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import { SessionMetadataUnavailableError } from "../../state/session-metadata-unavailable-error.js";
import { cloneEnvWithPlatformSemantics } from "../config-env-vars.js";
import {
  isSessionActivitySummaryCompatible,
  readSessionActivitySummary,
} from "./activity-summary.js";
import { resolveSessionLifecycleTimestampsWithHeader } from "./lifecycle-timestamps.js";
import { readSessionTranscriptBoundedMessageTailPageFromProjection } from "./session-accessor.sqlite-active-events-read.js";
import { hasPendingSessionTranscriptArchives } from "./session-accessor.sqlite-archive-store-kernel.js";
import { readSessionCreationSnapshotInDatabase } from "./session-accessor.sqlite-creation-read.js";
import { readExactSessionEntryCandidatesInDatabase } from "./session-accessor.sqlite-entry-cache.js";
import { readExactSessionEntryFactsInDatabase } from "./session-accessor.sqlite-entry-facts.worker.js";
import { listSqliteSessionEntriesFromDatabase } from "./session-accessor.sqlite-entry-list.read.js";
import {
  prepareExactSessionEntryRowReads,
  readExactSessionEntryRow,
  readSessionChildEntriesInDatabase,
  readSessionEntryByIdInDatabase,
} from "./session-accessor.sqlite-entry-read.js";
import { readSelectedSessionEntriesInDatabase } from "./session-accessor.sqlite-entry-selected.read.js";
import { participantRecordsBySessionKey } from "./session-accessor.sqlite-participant-projection.js";
import { readCurrentProjectionSnapshot } from "./session-accessor.sqlite-projection-read.js";
import { resolveSqliteScope } from "./session-accessor.sqlite-read-scope.js";
import { readSessionEntryReplacementState } from "./session-accessor.sqlite-replacement-read.js";
import { isOnActivePathInProjection } from "./session-accessor.sqlite-transcript-anchor.js";
import { readTranscriptHeaderFromDatabase } from "./session-accessor.sqlite-transcript-metadata-read.js";
import { readSessionTranscriptWatermarkInDatabase } from "./session-accessor.sqlite-transcript-watermark.js";
import { readSessionWorktreeOwnerFactsInDatabase } from "./session-accessor.sqlite-worktree-owner.js";
import type { SessionTranscriptReadScope } from "./session-accessor.types.js";
import {
  assertCanonicalSqliteSessionKeysCurrent,
  canonicalSessionKeyMigrationRequiredError,
  readWithCanonicalSessionReaderContinuation,
} from "./session-canonical-key.js";
import { readSessionColdMetadataInDatabase } from "./session-cold-storage-inventory.js";
import { prepareSessionColdSourceGuard } from "./session-cold-storage-source-guard.worker.js";
import { readSessionCreationReceipt } from "./session-creation-receipts.js";
import { createSessionEntryReadScope } from "./session-entry-cohort.worker.js";
import { prepareSessionEntryInspectionSnapshot } from "./session-entry-inspection-snapshot.worker.js";
import { captureSessionEntryReadSource } from "./session-entry-read-source.js";
import type {
  SessionExactEntriesWorkerInput,
  SessionExactEntriesWorkerResult,
} from "./session-entry-read.types.js";
import { sessionMemberSharingFacts } from "./session-member-access-facts.js";
import type { SessionRowDatabaseFacts } from "./session-row-facts.types.js";
import { listSessionMembersInDatabase } from "./session-sharing-store.kernel.js";
import { readSessionSourceChecks } from "./session-source-predicate.worker.js";
import type { SessionStoreProjectionWorkerInput } from "./session-store-projection.types.js";
import { readSessionEntryTranscriptFacts } from "./session-transcript-anchor-read.kernel.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import {
  MAX_SESSION_ROW_FACTS_KEYS,
  type SessionRowFactsWorkerInput,
  type SessionRowFactsWorkerResult,
  type SessionTranscriptWorkerValues,
} from "./session-transcript-worker.types.js";
import { normalizeStoreSessionKey } from "./store-entry.js";

/** Hydrate a newly admitted resident store using the projection lane's native reader. */
export function readSessionStoreProjection(
  request: SessionStoreProjectionWorkerInput,
): SessionTranscriptWorkerValues["session-store-projection"] {
  const env = cloneEnvWithPlatformSemantics(request.env);
  const scope = {
    agentId: request.database.agentId,
    databaseAgentId: request.database.agentId,
    storePath: request.database.path,
    projection: "list" as const,
    clone: false,
    env,
  };
  const result = withOpenClawAgentDatabaseReadOnly(
    (database) => {
      assertOpenClawAgentDatabaseIdentity(database, request.expectedIdentity);
      const source = readOpenClawAgentDatabaseIdentity(database);
      if (typeof source.identity !== "string") {
        throw new Error("Resident session projection requires a durable store");
      }
      const entries = listSqliteSessionEntriesFromDatabase(
        database,
        resolveSqliteScope({ ...scope, sessionKey: "" }),
        scope,
        { deferParticipants: true },
      );
      return {
        entries,
        source: {
          identity: source.identity,
          birthtime: source.birthtime,
          filename: source.filename,
        },
      };
    },
    { ...request.database, env },
  );
  return { kind: "session-store-projection", ...(result.found ? result.value : { entries: [] }) };
}

function selectsChildEntries(
  request: SessionExactEntriesWorkerInput,
): request is Extract<SessionExactEntriesWorkerInput, { selection: { kind: "children" } }> {
  return request.selection?.kind === "children";
}

/** Private source preparation belongs to the async worker dispatch, before native row reads. */
export async function readExactSessionEntriesWithLifecycleAsync(
  request: SessionExactEntriesWorkerInput,
  signal: AbortSignal,
): Promise<SessionExactEntriesWorkerResult> {
  signal.throwIfAborted();
  if (request.preserveSourceArtifacts) {
    const {
      preserveSourceArtifacts: _,
      expectedIdentity: admittedIdentity,
      inspectionSourcePath,
      inspectionSnapshot,
      ...selection
    } = request;
    // Cold sources are identified here, without opening or initializing the original database.
    const expectedIdentity =
      admittedIdentity ?? readDatabasePathIdentitySync(request.database.path);
    if (
      !expectedIdentity?.key.startsWith("file:") ||
      expectedIdentity.birthtime === undefined ||
      (request.projection !== "full" &&
        request.projection !== "sharing" &&
        request.projection !== "exact" &&
        request.projection !== "list" &&
        request.projection !== "worktree" &&
        request.projection !== undefined)
    ) {
      throw new Error("Session authority inspection requires its admitted physical source");
    }
    const assertOriginal = () => {
      assertExistingDatabaseIdentity(
        request.database.path,
        expectedIdentity.key,
        expectedIdentity.birthtime,
      );
      if (inspectionSourcePath) {
        const current = readDatabasePathIdentitySync(inspectionSourcePath);
        if (
          current.canonicalPath !== request.database.path ||
          current.key !== expectedIdentity.key ||
          current.birthtime !== expectedIdentity.birthtime
        ) {
          throw new Error("Session inspection locator changed after physical preparation");
        }
      }
    };
    assertOriginal();
    const snapshot = await prepareSessionEntryInspectionSnapshot(request, signal, expectedIdentity);
    let result: SessionExactEntriesWorkerResult;
    let cleaned: boolean;
    try {
      signal.throwIfAborted();
      assertOriginal();
      snapshot.assertCurrent?.();
      const read = withArtifactPreservingStateReads(() =>
        withFreshOpenClawAgentDatabaseReadOnly(
          (database) => {
            assertCanonicalSqliteSessionKeysCurrent(database);
            return readExactSessionEntriesWithLifecycle(
              {
                ...selection,
                database: { agentId: database.agentId, path: database.path },
                expectedIdentity: inspectionSnapshot ?? readDatabasePathIdentitySync(database.path),
              },
              database,
            );
          },
          { ...request.database, path: snapshot.location, env: request.env },
        ),
      );
      assertOriginal();
      if (!read.found) {
        if (read.reason === "database-missing") {
          throw new Error("Session entry read lost its captured physical owner");
        }
        throw new SessionMetadataUnavailableError(read.reason);
      }
      // Keep the private reader's identity intact. The host binds this copy provenance
      // to its pre-dispatch source and retained writer publications before disclosure.
      result = {
        ...read.value,
        snapshotSource: {
          agentId: request.database.agentId,
          path: request.database.path,
          databaseIdentity: expectedIdentity.key.slice("file:".length),
          databaseBirthtime: expectedIdentity.birthtime,
        },
      };
    } finally {
      cleaned = await snapshot.cleanupAsync();
    }
    if (!cleaned) {
      throw new Error("Session authority snapshot cleanup failed");
    }
    return result;
  }
  return readExactSessionEntriesWithLifecycle(request);
}

/** Exact facts are one statement; richer selections retain their shared snapshot. */
export function readExactSessionEntriesWithLifecycle(
  request: SessionExactEntriesWorkerInput,
  capturedDatabase?: OpenClawAgentReadOnlyDatabase,
): SessionExactEntriesWorkerResult {
  if (request.preserveSourceArtifacts) {
    throw new Error("Artifact-preserving session inspection requires async preparation");
  }
  if (request.sourceChecks) {
    return readSessionSourceChecks(request, capturedDatabase);
  }
  const { readDatabase, snapshot, assertCanonicalRead } =
    createSessionEntryReadScope(capturedDatabase);
  if (selectsChildEntries(request)) {
    const { parentSessionKeys } = request.selection;
    const result = readDatabase(
      (database) => {
        assertCanonicalRead(database, request.expectedIdentity);
        return {
          kind: "session-exact-entries" as const,
          entries: readSessionChildEntriesInDatabase(
            database,
            parentSessionKeys,
            request.snapshotFields ?? request.projection,
          ),
          lifecycleTimestamps: {},
        };
      },
      { ...request.database, env: request.env },
    );
    if (!result.found && result.reason !== "database-missing") {
      throw new SessionMetadataUnavailableError(result.reason);
    }
    return result.found
      ? result.value
      : { kind: "session-exact-entries", entries: [], lifecycleTimestamps: {} };
  }
  if (
    !request.selection &&
    (request.projection === undefined ||
      request.projection === "full" ||
      request.projection === "exact") &&
    !request.manualCompact &&
    !request.replyInitializationSessionKey &&
    !request.transcript &&
    request.sessionKeys.length <= MAX_SESSION_ROW_FACTS_KEYS
  ) {
    const result = readDatabase(
      (database) => {
        const read = () => {
          const source = captureSessionEntryReadSource(database, request.expectedIdentity);
          const identity = readOpenClawAgentDatabaseIdentity(database);
          const facts = readExactSessionEntryFactsInDatabase(
            database,
            request.sessionKeys,
            request.snapshotFields ?? "full",
          );
          return {
            kind: "session-exact-entries" as const,
            ...facts,
            source,
            databaseIdentity: { ...identity, identity: source.databaseIdentity },
            lifecycleTimestamps: resolveSessionLifecycleTimestampsWithHeader({
              entry: facts.entries.find(
                ({ sessionKey }) => sessionKey === request.lifecycleSessionKey,
              )?.entry,
              agentId: database.agentId,
              sessionKey: request.lifecycleSessionKey,
              readHeader: ({ sessionId }) => readTranscriptHeaderFromDatabase(database, sessionId),
            }),
          };
        };
        // Lifecycle metadata uses the captured session ID. A replaced header may be newer
        // than the entry; its own transcript snapshot suffices for this descriptive fallback.
        return read();
      },
      { ...request.database, env: request.env },
    );
    if (result.found) {
      return result.value;
    }
    if (result.reason !== "database-missing") {
      throw new SessionMetadataUnavailableError(result.reason);
    }
    if (request.expectedIdentity?.key.startsWith("file:")) {
      throw new Error("Session entry read lost its captured physical owner");
    }
    return { kind: "session-exact-entries", entries: [], lifecycleTimestamps: {} };
  }
  if (
    (request.projection === "exact" || request.projection === "worktree") &&
    !request.transcript
  ) {
    // Logical accessors validate only their candidates; unrelated rows are not listing admission.
    let source: SessionExactEntriesWorkerResult["source"];
    const read = readDatabase(
      (database) => {
        source = captureSessionEntryReadSource(database, request.expectedIdentity);
        if (request.projection === "worktree" && !request.manualCompact) {
          return {
            entries: readSessionWorktreeOwnerFactsInDatabase(database, request.sessionKeys),
          };
        }
        using sourceGuard = prepareSessionColdSourceGuard(
          { ...request.database, env: request.env },
          request.manualCompact?.sources,
        );
        return snapshot(database, () => {
          const entries =
            request.projection === "worktree"
              ? readSessionWorktreeOwnerFactsInDatabase(database, request.sessionKeys)
              : request.sessionKeys.flatMap((sessionKey) => {
                  const entry = readExactSessionEntryRow(
                    database,
                    sessionKey,
                    request.snapshotFields ?? "full",
                    "canonical",
                  )?.entry;
                  return entry ? [{ sessionKey, entry }] : [];
                });
          return {
            entries,
            ...(request.manualCompact
              ? {
                  manualCompact: {
                    ...readSessionColdMetadataInDatabase(
                      database,
                      request.manualCompact.sessionId,
                      request.readCustody,
                    ),
                    refusedSource: sourceGuard.read(
                      database,
                      new Map(
                        request.sessionKeys.map((key) => [
                          key,
                          entries.find((row) => row.sessionKey === key)?.entry,
                        ]),
                      ),
                    ).refusedSource,
                  },
                }
              : {}),
          };
        });
      },
      { ...request.database, env: request.env },
    );
    if (!read.found && read.reason !== "database-missing") {
      throw new SessionMetadataUnavailableError(read.reason);
    }
    if (!read.found && request.expectedIdentity?.key.startsWith("file:")) {
      throw new Error("Session entry read lost its captured physical owner");
    }
    return {
      kind: "session-exact-entries",
      source,
      ...(read.found ? read.value : { entries: [] }),
      lifecycleTimestamps: {},
    };
  }
  const result = readDatabase(
    (database) =>
      request.projection === "list"
        ? {
            kind: "session-exact-entries" as const,
            source: captureSessionEntryReadSource(database, request.expectedIdentity),
            entries: readSelectedSessionEntriesInDatabase(database, request.sessionKeys ?? [], {
              continuation: request.continuation,
              ...(request.selection?.kind === "label" ? { label: request.selection.label } : {}),
              ...(request.selection?.kind === "session-id-or-key"
                ? { sessionIdOrKey: request.selection.sessionIdOrKey }
                : {}),
              ...(request.selection?.kind === "transcript-aliases"
                ? { transcriptSessionIds: request.selection.sessionIds }
                : {}),
            }),
            lifecycleTimestamps: {},
          }
        : withSqlitePostCommitPublications(sqlPublicationAnchor(database.db), () =>
            snapshot(database, () => {
              assertCanonicalRead(database, request.expectedIdentity);
              if (request.projection === "creation-receipt") {
                if (!request.creationDigest) {
                  throw new Error("Creation receipt lookup requires its digest");
                }
                return {
                  kind: "session-exact-entries" as const,
                  entries: [],
                  lifecycleTimestamps: {},
                  creationReceipt: readSessionCreationReceipt(database, request.creationDigest),
                };
              }
              if (request.projection === "creation") {
                const { identity, canonicalPath } = readOpenClawAgentDatabaseIdentity(database);
                const sessionKey = request.sessionKeys[0];
                if (
                  typeof identity !== "string" ||
                  !sessionKey ||
                  request.sessionKeys.length !== 1
                ) {
                  throw new Error(
                    "Session creation snapshot requires its durable owner and target",
                  );
                }
                return {
                  kind: "session-exact-entries" as const,
                  entries: [],
                  lifecycleTimestamps: {},
                  creation: {
                    ...readSessionCreationSnapshotInDatabase(
                      database,
                      sessionKey,
                      request.creationLabel,
                    ),
                    databaseIdentity: identity,
                    databasePath: canonicalPath,
                  },
                };
              }
              if (request.projection === "replacement") {
                const identity = readOpenClawAgentDatabaseIdentity(database).identity;
                if (typeof identity !== "string" || !request.replacementSelection) {
                  throw new Error(
                    "Session replacement snapshot requires its durable owner and selection",
                  );
                }
                const replacement = readSessionEntryReplacementState(
                  database,
                  request.replacementSelection,
                );
                return {
                  kind: "session-exact-entries" as const,
                  entries: replacement.entries,
                  lifecycleTimestamps: {},
                  replacement: { ...replacement, databaseIdentity: identity },
                };
              }
              const selectedById =
                request.selection?.kind === "session-id"
                  ? readSessionEntryByIdInDatabase(database, {
                      sessionId: request.selection.sessionId,
                      orderBy: request.selection.orderBy,
                      projection: request.projection === "sharing" ? "list" : "full",
                    })
                  : undefined;
              const selected = request.selection
                ? ok(selectedById ? [selectedById] : [])
                : expectDefined(
                    readExactSessionEntryCandidatesInDatabase(
                      database,
                      [request.sessionKeys],
                      request.projection === "sharing"
                        ? "list"
                        : (request.snapshotFields ?? "full"),
                      { validation: capturedDatabase ? "canonical" : undefined },
                    )[0],
                    "exact session read result",
                  );
              if (!selected.ok) {
                throw selected.error;
              }
              if (request.replyInitializationSessionKey) {
                const parent = selected.value.find(
                  ({ sessionKey }) => sessionKey === request.replyInitializationSessionKey,
                )?.entry.parentSessionKey;
                const parentKey = parent ? normalizeStoreSessionKey(parent) : undefined;
                if (
                  parentKey &&
                  !selected.value.some(({ sessionKey }) => sessionKey === parentKey)
                ) {
                  const related = expectDefined(
                    readExactSessionEntryCandidatesInDatabase(
                      database,
                      [[parentKey]],
                      request.snapshotFields ?? "full",
                      { validation: capturedDatabase ? "canonical" : undefined },
                    )[0],
                    "reply initialization parent read result",
                  );
                  if (!related.ok) {
                    throw related.error;
                  }
                  selected.value.push(...related.value);
                }
              }
              if (request.projection === "sharing") {
                const source = readOpenClawAgentDatabaseIdentity(database);
                const { identity } = source;
                if (typeof identity !== "string" || !isOpenClawAgentDatabasePathCurrent(database)) {
                  throw new Error("Private session facts require their process-held owner");
                }
                const presentKeys = new Set(selected.value.map(({ sessionKey }) => sessionKey));
                const missingKeys = (request.sessionKeys ?? []).filter(
                  (key) => !presentKeys.has(key),
                );
                const placeholders = missingKeys.length
                  ? executeSqliteQuerySync(
                      database.db,
                      getNodeSqliteKysely<OpenClawAgentKyselyDatabase>(database.db)
                        .selectFrom("session_nodes as node")
                        .leftJoin("session_windows as window", (join) =>
                          join
                            .onRef("window.session_id", "=", "node.current_session_id")
                            .onRef("window.session_key", "=", "node.session_key"),
                        )
                        .select([
                          "node.session_key",
                          "node.current_session_id",
                          "node.entry_json",
                          "node.entry_valid",
                          "window.session_id as retained_session_id",
                        ])
                        .where("node.session_key", "in", sqliteStringSet(missingKeys)),
                    ).rows.map((row) => {
                      if (
                        row.entry_json !== "{}" ||
                        row.entry_valid !== -1 ||
                        row.retained_session_id !== row.current_session_id
                      ) {
                        throw canonicalSessionKeyMigrationRequiredError(
                          `invalid retained session row requires repair for ${row.session_key}`,
                        );
                      }
                      return { sessionKey: row.session_key, sessionId: row.current_session_id };
                    })
                  : [];
                return {
                  kind: "session-exact-entries" as const,
                  ...(request.includeAuthorization
                    ? { databaseIdentity: { ...source, identity } }
                    : {}),
                  entries: selected.value,
                  lifecycleTimestamps: {},
                  sharing: {
                    source: { agentId: database.agentId, path: database.path },
                    databaseIdentity: `file:${identity}`,
                    placeholders,
                    members: selected.value.map(({ sessionKey }) =>
                      sessionMemberSharingFacts(
                        sessionKey,
                        listSessionMembersInDatabase(database, sessionKey),
                      ),
                    ),
                  },
                };
              }
              const entry = selected.value.find(
                ({ sessionKey }) => sessionKey === request.lifecycleSessionKey,
              )?.entry;
              const identity = request.includeAuthorization
                ? readOpenClawAgentDatabaseIdentity(database)
                : undefined;
              if (
                identity &&
                (typeof identity.identity !== "string" ||
                  !isOpenClawAgentDatabasePathCurrent(database))
              ) {
                throw new Error("Session database physical identity changed");
              }
              return {
                ...(identity && typeof identity.identity === "string"
                  ? { databaseIdentity: { ...identity, identity: identity.identity } }
                  : {}),
                ...(request.includeMembers
                  ? {
                      members: Object.fromEntries(
                        selected.value.map(({ sessionKey }) => [
                          sessionKey,
                          listSessionMembersInDatabase(database, sessionKey),
                        ]),
                      ),
                    }
                  : {}),
                ...(request.includeParticipantRecords
                  ? {
                      participantRecords: Object.fromEntries(
                        participantRecordsBySessionKey(
                          database.db,
                          request.sessionKeys ?? selected.value.map(({ sessionKey }) => sessionKey),
                        ),
                      ),
                    }
                  : {}),
                kind: "session-exact-entries" as const,
                entries: selected.value,
                ...readSessionEntryTranscriptFacts(database, request, selected.value),
                ...(request.projection === "lifecycle"
                  ? { pendingArchives: hasPendingSessionTranscriptArchives(database) }
                  : {}),
                lifecycleTimestamps: resolveSessionLifecycleTimestampsWithHeader({
                  entry,
                  agentId: database.agentId,
                  sessionKey: request.lifecycleSessionKey,
                  readHeader: ({ sessionId }) =>
                    readTranscriptHeaderFromDatabase(database, sessionId),
                }),
              };
            }),
          ),
    { ...request.database, env: request.env },
  );
  if (result.found) {
    return result.value;
  }
  if (result.reason !== "database-missing") {
    throw new SessionMetadataUnavailableError(result.reason);
  }
  if (request.expectedIdentity?.key.startsWith("file:")) {
    throw new Error("Session entry read lost its captured physical owner");
  }
  return {
    kind: "session-exact-entries",
    entries: [],
    lifecycleTimestamps: {},
    ...(request.projection === "lifecycle" ? { pendingArchives: false } : {}),
  };
}

/** Entry, board presence, and summary validity describe one committed snapshot. */
export function readSessionRowDatabaseFacts(
  request: SessionRowFactsWorkerInput,
  /** Display reads load the title reader lazily; selection reads never need it. */
  readFirstUserMessage?: (scope: SessionTranscriptReadScope) => string | null,
): SessionRowFactsWorkerResult {
  if (request.sessionKeys.length > MAX_SESSION_ROW_FACTS_KEYS) {
    throw new Error(`Session row facts support at most ${MAX_SESSION_ROW_FACTS_KEYS} keys`);
  }
  if (request.sessionKeys.length === 0) {
    return { kind: "session-row-facts", rows: [] };
  }
  const env = cloneEnvWithPlatformSemantics(request.env);
  const transcriptScope = { agentId: request.database.agentId, storePath: request.database.path };
  const result = withOpenClawAgentDatabaseReadOnly(
    (database) =>
      readWithCanonicalSessionReaderContinuation(database, request.continuation, () => {
        const read = () => {
          const readRow = prepareExactSessionEntryRowReads(
            database,
            request.sessionKeys,
            "list",
            "canonical",
            { includeBoardPresence: true, includeRowTranscriptProjection: true },
          );
          return {
            kind: "session-row-facts" as const,
            rows: request.sessionKeys.flatMap((sessionKey) => {
              const selected = readRow(sessionKey);
              if (!selected) {
                return [];
              }
              const { entry } = selected;
              // Metadata creates a window before any transcript exists. Its missing
              // preview cache is not an unknown history requiring optional backfill.
              const storedTranscript = !selected.row.row_transcript_present
                ? EMPTY_SESSION_ROW_TRANSCRIPT_PROJECTION
                : readStoredSessionRowTranscriptProjection({
                    json: selected.row.row_transcript_json,
                    updatedAt: selected.row.row_transcript_updated_at,
                    transcriptUpdatedAt: selected.row.row_transcript_source_updated_at,
                    indexedSeq: selected.row.row_transcript_indexed_seq,
                  });
              // A legacy or append-only cache misses facts; a display row's exact read owns them.
              const transcript =
                !request.transcript ||
                (storedTranscript &&
                  storedTranscript.lastAssistantMessage !== "unknown" &&
                  storedTranscript.hasMessages !== undefined)
                  ? storedTranscript
                  : (readSessionRowTranscriptFieldsInDatabase(database, {
                      ...transcriptScope,
                      sessionKey,
                      sessionId: entry.sessionId,
                    }) ?? storedTranscript);
              const facts: SessionRowDatabaseFacts = {
                sessionKey,
                entry,
                hasBoard:
                  selected.row.session_key === sessionKey && selected.row.board_present === 1,
                // An exact read settles unreadable (cold) history: no preview.
                transcriptPreview: transcript
                  ? transcript.lastMessagePreview
                  : request.transcript
                    ? null
                    : undefined,
                transcriptHasMessages: transcript?.hasMessages,
                // An exact read settles the assistant fact even when history is unreadable.
                transcriptAssistantMessage:
                  transcript &&
                  transcript.lastAssistantMessage !== "unchanged" &&
                  transcript.lastAssistantMessage !== "unknown"
                    ? transcript.lastAssistantMessage
                    : request.transcript
                      ? null
                      : "unknown",
                transcriptTerminalModel: transcript?.terminalModel,
              };
              // Only a settled failed title shows the first message, never as a saved name.
              if (readFirstUserMessage && needsSessionRowFallbackTitle(entry)) {
                facts.fallbackTitle = !transcript?.hasMessages
                  ? null
                  : readFirstUserMessage({
                      ...transcriptScope,
                      env,
                      sessionKey,
                      sessionId: entry.sessionId,
                      sessionEntry: { sessionId: entry.sessionId },
                    });
              }
              const summary = readSessionActivitySummary(entry);
              if (summary) {
                facts.activitySummaryCompatible = null;
                if (summary.coveredMessages > 0 || summary.leafEntryId) {
                  try {
                    const compatibility = readCurrentProjectionSnapshot(
                      database,
                      {
                        agentId: database.agentId,
                        path: database.path,
                        sessionKey,
                        sessionId: entry.sessionId,
                      },
                      (projection) => ({
                        watermark: {
                          generation: projection.version.generation,
                          maxSeq: projection.version.rawSeq,
                        },
                        compatible: isSessionActivitySummaryCompatible(summary, {
                          generation: projection.version.generation,
                          totalMessages: readSessionTranscriptBoundedMessageTailPageFromProjection(
                            projection,
                            { maxBytes: 0, maxMessages: 0, offset: 0 },
                          ).totalMessages,
                          isOnActivePath: (entryId) =>
                            isOnActivePathInProjection(projection, entryId),
                        }),
                      }),
                      undefined,
                      { allowCold: true },
                    );
                    if (compatibility.kind === "value") {
                      facts.activitySummaryWatermark = compatibility.value.watermark;
                      facts.activitySummaryCompatible = compatibility.value.compatible;
                    }
                  } catch (error) {
                    if (!(error instanceof SessionTranscriptColdError)) {
                      throw error;
                    }
                  }
                }
                if (!facts.activitySummaryWatermark) {
                  facts.activitySummaryWatermark = readSessionTranscriptWatermarkInDatabase(
                    database,
                    entry.sessionId,
                  );
                  if (summary.generation !== facts.activitySummaryWatermark.generation) {
                    facts.activitySummaryCompatible = false;
                  } else if (summary.coveredMessages === 0 && !summary.leafEntryId) {
                    facts.activitySummaryCompatible = true;
                  }
                }
              }
              return facts;
            }),
          };
        };
        return withSqlitePostCommitPublications(sqlPublicationAnchor(database.db), () =>
          database.db.isTransaction ? read() : runSqliteReadSnapshotSync(database.db, read),
        );
      }),
    { ...request.database, env: request.env },
  );
  if (result.found) {
    return result.value;
  }
  if (result.reason !== "database-missing") {
    throw new SessionMetadataUnavailableError(result.reason);
  }
  return { kind: "session-row-facts", rows: [] };
}
