import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readSessionRowTranscriptFieldsInDatabase } from "../../gateway/session-row-transcript-backfill.worker.js";
import { readStoredSessionRowTranscriptProjection } from "../../gateway/session-row-transcript-preview.js";
import { executeSqliteQueryTakeFirstSync } from "../../infra/kysely-sync.js";
import { advanceInheritedTranscriptUsageInTransaction } from "../../infra/session-cost-usage-write-through.js";
import {
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { TranscriptV2Database } from "../../state/openclaw-agent-transcript-v2-schema.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { resolveLifecyclePrimaryEntry } from "./session-accessor.sqlite-entry-snapshot.js";
import {
  buildForkedChildTranscriptEvents,
  planParentForkDecision,
  resolveParentForkSourceTranscript,
} from "./session-accessor.sqlite-parent-fork.js";
import { loadTranscriptEventsFromDatabase } from "./session-accessor.sqlite-read.js";
import type { ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import {
  readTranscriptContextVersionInTransaction,
  readTranscriptGenerationInTransaction,
  touchTranscriptMutationInTransaction,
} from "./session-accessor.sqlite-transcript-state.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import type { SharedForkPath } from "./session-fork-path.js";
import { copySessionForkProjection } from "./session-fork-projection-copy.js";
import {
  SessionForkTooLargeError,
  SqliteTranscriptMutationConflictError,
} from "./session-mutation-conflict-error.js";
import {
  decideSharedForkLimit,
  isCurrentForkSource,
  selectSharedSessionFork,
  type SessionSharedForkIntent,
} from "./session-shared-fork-plan.js";
import { sameSessionTranscriptContextVersion } from "./session-transcript-context-version.js";
import { isSessionTranscriptLeafControl } from "./transcript-tree.js";
import { convertTranscriptToV2 } from "./transcript-v2-convert.worker.js";
import { shareTranscriptRuns } from "./transcript-v2-ranges.js";
import { mayShareTranscript } from "./transcript-v2-read.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";

function readSharedForkPreview(
  database: OpenClawAgentDatabase,
  sessionId: string,
  lastSeq: number,
) {
  const db = getTranscriptKysely<Pick<DB, "session_windows">>(database.db);
  const row = executeSqliteQueryTakeFirstSync(
    database.db,
    db
      .selectFrom("session_windows")
      .select(["row_transcript_json", "row_transcript_updated_at", "transcript_updated_at"])
      .where("session_id", "=", sessionId),
  );
  return row
    ? readStoredSessionRowTranscriptProjection({
        json: row.row_transcript_json,
        updatedAt: row.row_transcript_updated_at,
        transcriptUpdatedAt: row.transcript_updated_at,
        indexedSeq: lastSeq,
      })
    : undefined;
}

function appendForkedTail(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
  own: readonly TranscriptEvent[],
): void {
  const controls = isSessionTranscriptLeafControl(own.at(-1)) ? 1 : 0;
  const entries = own.length - controls;
  for (const events of [own.slice(0, entries), own.slice(entries)]) {
    if (events.length) {
      appendTranscriptEventsInTransaction(database, scope, events, {
        transcriptStorage: "v2",
        readBranchPath: () => undefined,
      });
    }
  }
}

export function commitSharedSessionFork(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
  prepared: readonly TranscriptEvent[],
  intent: SessionSharedForkIntent,
): void {
  if (!mayShareTranscript(database.db, intent.sourceSessionId)) {
    throw new SqliteTranscriptMutationConflictError(intent.sourceSessionId);
  }
  if (
    !database.db.isTransaction ||
    intent.databaseAgentId !== database.agentId ||
    intent.databasePath !== database.path ||
    intent.sourceSessionId === scope.sessionId ||
    !isRecord(prepared[0]) ||
    prepared[0].type !== "session" ||
    prepared[0].id !== scope.sessionId ||
    typeof prepared[0].parentSession !== "string" ||
    intent.path.lastSeq > (intent.sourceVersion.rawSeq ?? 0) ||
    !isCurrentForkSource(database, intent.sourceSessionKey, intent.sourceSessionId) ||
    readSessionColdTranscript(database.db, intent.sourceSessionId)
  ) {
    throw new SqliteTranscriptMutationConflictError(intent.sourceSessionId);
  }
  const current = readTranscriptContextVersionInTransaction(database, intent.sourceSessionId);
  const sourceHead = current.rawSeq;
  if (
    current.generation !== intent.sourceVersion.generation ||
    sourceHead === null ||
    sourceHead < intent.path.lastSeq
  ) {
    throw new SqliteTranscriptMutationConflictError(intent.sourceSessionId);
  }
  const db = getTranscriptKysely<
    TranscriptV2Database &
      Pick<DB, "transcript_events" | "transcript_event_identities" | "session_windows">
  >(database.db);
  if (
    executeSqliteQueryTakeFirstSync(
      database.db,
      db
        .selectFrom("transcript_events")
        .select("seq")
        .where("session_id", "=", scope.sessionId)
        .limit(1),
    )
  ) {
    throw new Error("Shared transcript fork requires a new destination");
  }
  let events = prepared;
  let path = intent.path;
  const input = {
    sessionKey: intent.sourceSessionKey,
    sessionId: intent.sourceSessionId,
    parentSessionFile: prepared[0].parentSession,
    targetSessionId: scope.sessionId,
    forkFrom: intent.forkFrom,
  };
  const unchanged = sameSessionTranscriptContextVersion(intent.sourceVersion, current);
  if (intent.limit) {
    const parentEntry = resolveLifecyclePrimaryEntry(database, {
      canonicalKey: input.sessionKey,
      storeKeys: [input.sessionKey],
    })?.entry;
    if (parentEntry?.sessionId !== input.sessionId) {
      throw new SqliteTranscriptMutationConflictError(input.sessionId);
    }
    const decision = unchanged
      ? planParentForkDecision(parentEntry, undefined, {
          maxTokens: intent.limit.maxTokens,
          preferTranscriptEstimate: input.forkFrom === "last-completed",
        })
      : decideSharedForkLimit(database, input, { ...intent.limit, parentEntry }, intent).decision;
    if (decision?.status === "skip") {
      throw new SessionForkTooLargeError(
        `parent session is too large to fork (${decision.parentTokens}/${decision.maxTokens} tokens)`,
      );
    }
  }
  if (!unchanged) {
    const selected = selectSharedSessionFork(database, input, intent.path);
    if (!selected) {
      const source = resolveParentForkSourceTranscript(
        loadTranscriptEventsFromDatabase(database, input.sessionId),
        input.forkFrom,
      );
      if (!source) {
        throw new SqliteTranscriptMutationConflictError(input.sessionId);
      }
      appendTranscriptEventsInTransaction(
        database,
        scope,
        buildForkedChildTranscriptEvents({ ...input, source }),
        { transcriptStorage: "v2" },
      );
      return;
    }
    events = selected.events;
    path = selected.sharedFork.path;
  }
  const [header, ...own] = events;
  if (!header) {
    throw new SqliteTranscriptMutationConflictError(intent.sourceSessionId);
  }
  publishSharedTranscript(database, scope, {
    sourceSessionId: intent.sourceSessionId,
    sourceHead,
    header,
    path,
  });
  appendForkedTail(database, scope, own);
}

export function publishSharedTranscript(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
  source: {
    sourceSessionId: string;
    sourceHead: number;
    header: TranscriptEvent;
    path: SharedForkPath;
  },
): void {
  const { sourceSessionId, sourceHead, path } = source;
  const { lastSeq } = path;
  if (!convertTranscriptToV2(database.db, sourceSessionId)) {
    throw new SqliteTranscriptMutationConflictError(sourceSessionId);
  }
  withSqliteDatabaseWriteScope(
    database.db,
    [scope.sessionKey, sqliteSessionIdWriteScope(scope.sessionId)],
    () => {
      appendTranscriptEventsInTransaction(database, scope, [source.header], {
        transcriptStorage: "v2",
        scheduleProjectionReconcile: false,
      });
      shareTranscriptRuns(database.db, sourceSessionId, scope.sessionId, path.runs);
      copySessionForkProjection(
        database,
        sourceSessionId,
        scope.sessionId,
        sourceHead,
        lastSeq,
        path.leafEventId,
      );
      const preview =
        (lastSeq === sourceHead
          ? readSharedForkPreview(database, sourceSessionId, lastSeq)
          : undefined) ??
        readSessionRowTranscriptFieldsInDatabase(database, {
          ...scope,
          storePath: database.path,
        });
      if (!preview || preview.indexedSeq !== lastSeq) {
        throw new SqliteTranscriptMutationConflictError(sourceSessionId);
      }
      advanceInheritedTranscriptUsageInTransaction(
        database.db,
        { agentId: scope.agentId, sessionId: scope.sessionId, storePath: database.path },
        lastSeq,
        () => readTranscriptGenerationInTransaction(database, scope.sessionId),
      );
      touchTranscriptMutationInTransaction(database, scope.sessionId, {
        projectionReady: true,
        rowTranscript: preview,
      });
    },
  );
}

export function appendCreatedTranscriptInTransaction(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
  events: Iterable<TranscriptEvent>,
  sharedFork?: SessionSharedForkIntent,
): void {
  if (sharedFork) {
    commitSharedSessionFork(database, scope, [...events], sharedFork);
  } else {
    appendTranscriptEventsInTransaction(database, scope, events);
  }
}
