import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import {
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { preparePriorWorkspaceRewriteInTransaction } from "./session-accessor.sqlite-prior-workspace.js";
import { selectActiveTranscriptIdentityRows } from "./session-accessor.sqlite-projection-read.js";
import {
  readEventTimestamp,
  readTranscriptEventId,
  type SqliteTranscriptStorageRow,
} from "./session-accessor.sqlite-read.js";
import { getSessionKysely, type ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import { insertTranscriptRowsWithoutProjectionInTransaction } from "./session-accessor.sqlite-transcript-batch.js";
import {
  pruneTranscriptReactionsInTransaction,
  readTranscriptGenerationInTransaction,
  readTranscriptMutationStateInTransaction,
  rotateTranscriptGenerationInTransaction,
  touchTranscriptMutationInTransaction,
  readNextTranscriptSeq,
} from "./session-accessor.sqlite-transcript-state.js";
import { prepareIncrementalSuffixIdempotencyMutation } from "./session-accessor.sqlite-transcript-suffix-idempotency.js";
import {
  markSessionTranscriptIndexDirtyInTransaction,
  replaceSessionTranscriptIndexSuffixInTransaction,
  sessionTranscriptIndexNeedsReconcile,
  SYNC_REBUILD_MAX_BYTES,
  SYNC_REBUILD_MAX_ROWS,
  type SessionTranscriptIndexProjection,
} from "./session-transcript-index.js";
import { hasTranscriptMessage } from "./session-transcript-projection-append.js";
import { scheduleTranscriptProjectionReconcile } from "./session-transcript-reconcile.js";
import {
  projectTranscriptRetainedDataSql,
  stageRetainedTranscriptData,
} from "./session-transcript-retained-data.js";
import {
  prepareFullTranscriptSuffixMutation,
  prepareTranscriptIndexProjection,
} from "./session-transcript-suffix-projection.js";
import { canonicalizeTranscriptEventMedia } from "./transcript-event-media.js";
import { readMessageIdempotencyKey } from "./transcript-message-identity.js";
import { transcriptEventJsonSql, transcriptEventNavigationSql } from "./transcript-payload.js";
import {
  isSessionTranscriptLeafControl,
  parseSessionTranscriptTreeEntry,
} from "./transcript-tree.js";
import {
  dropTranscriptGaps,
  isolateTranscriptEvents,
  isolateTranscriptRows,
  transcriptSeqAtIndex,
} from "./transcript-v2-ranges.js";
import { mayShareTranscript } from "./transcript-v2-read.js";

type SqliteTranscriptSuffixMutationPlan = {
  expectedRows: readonly SqliteTranscriptStorageRow[];
  retainedCustomDataIds?: readonly string[];
  incremental?: {
    projectionWasHealthy: boolean;
    removedMessageIds: readonly string[];
    retainedActiveCount: number;
    suffixIdentityKeys: readonly (readonly [string, string | null])[];
    replacementByIdempotencyKey: readonly (readonly [string, string])[];
  };
  next: readonly TranscriptEvent[];
  nextCreatedAt: readonly number[];
  nextProjection: SessionTranscriptIndexProjection;
  prefixLength: number;
  previousProjection?: SessionTranscriptIndexProjection;
  startSeq: number;
};

function readTranscriptSuffixStorageRows(
  database: OpenClawAgentDatabase,
  sessionId: string,
  startSeq: number,
  expectedRows: number,
  retainedCustomDataIds: readonly string[],
): SqliteTranscriptStorageRow[] {
  return executeSqliteQuerySync(
    database.db,
    getSessionKysely(database.db)
      .selectFrom("transcript_events")
      .select([
        "created_at",
        projectTranscriptRetainedDataSql(
          database.db,
          transcriptEventJsonSql(database.db),
          retainedCustomDataIds,
        ).as("event_json"),
        "seq",
      ])
      .where("session_id", "=", sessionId)
      .where("seq", ">=", startSeq)
      .orderBy("seq", "asc")
      .limit(expectedRows + 1),
  ).rows.map((row) => ({ createdAt: row.created_at, eventJson: row.event_json, seq: row.seq }));
}

function prepareIncrementalTranscriptSuffixMutation(
  database: OpenClawAgentDatabase,
  resolved: ResolvedTranscriptScope,
  expectedEvents: readonly TranscriptEvent[],
  nextEvents: readonly TranscriptEvent[],
  persistedPrefixLength: number,
  expectedMutationAt?: number | null,
  eventsStartAtPersistedPrefix = false,
  retainedCustomDataIds: readonly string[] = [],
): SqliteTranscriptSuffixMutationPlan {
  const expectedTail = (
    eventsStartAtPersistedPrefix ? expectedEvents : expectedEvents.slice(persistedPrefixLength)
  ).map(canonicalizeTranscriptEventMedia);
  const nextTail = (
    eventsStartAtPersistedPrefix ? nextEvents : nextEvents.slice(persistedPrefixLength)
  ).map(canonicalizeTranscriptEventMedia);
  if (expectedTail.length > SYNC_REBUILD_MAX_ROWS || nextTail.length > SYNC_REBUILD_MAX_ROWS) {
    throw new Error(
      `Transcript suffix exceeds synchronous planning row limit for ${resolved.sessionId}`,
    );
  }
  const expectedJson = expectedTail.map((event) => JSON.stringify(event));
  const nextJson = nextTail.map((event) => JSON.stringify(event));
  let bytes = 0;
  for (const json of [...expectedJson, ...nextJson]) {
    bytes += Buffer.byteLength(json, "utf8");
    if (bytes > SYNC_REBUILD_MAX_BYTES) {
      throw new Error(
        `Transcript suffix exceeds synchronous planning byte limit for ${resolved.sessionId}`,
      );
    }
  }
  let localPrefixLength = 0;
  while (
    localPrefixLength < expectedJson.length &&
    localPrefixLength < nextJson.length &&
    expectedJson[localPrefixLength] === nextJson[localPrefixLength]
  ) {
    localPrefixLength += 1;
  }
  if (nextTail.length > expectedTail.length) {
    throw new Error(
      `Transcript mutation is not a bounded suffix removal for ${resolved.sessionId}`,
    );
  }

  if (
    expectedMutationAt !== undefined &&
    readTranscriptMutationStateInTransaction(database, resolved.sessionId).updatedAt !==
      expectedMutationAt
  ) {
    throw new Error(
      `SQLite transcript changed while preparing suffix removal for ${resolved.sessionId}`,
    );
  }
  const db = getSessionKysely(database.db);
  const persistedPrefixSeq = eventsStartAtPersistedPrefix
    ? persistedPrefixLength
    : transcriptSeqAtIndex(database.db, resolved.sessionId, persistedPrefixLength);
  const storedTail = readTranscriptSuffixStorageRows(
    database,
    resolved.sessionId,
    persistedPrefixSeq,
    expectedTail.length,
    retainedCustomDataIds,
  );
  if (
    storedTail.length !== expectedJson.length ||
    storedTail.some((row, index) => row.eventJson !== expectedJson[index])
  ) {
    throw new Error(
      `SQLite transcript changed while preparing suffix removal for ${resolved.sessionId}`,
    );
  }

  const expectedRows = storedTail.slice(localPrefixLength);
  const next = nextTail.slice(localPrefixLength);
  const startSeq = expectedRows[0]?.seq ?? (storedTail.at(-1)?.seq ?? persistedPrefixSeq - 1) + 1;
  const storedCreatedAtByEventId = new Map(
    expectedTail.flatMap((event, index) => {
      const eventId = readTranscriptEventId(event);
      const createdAt = storedTail[index]?.createdAt;
      return eventId && createdAt !== undefined ? [[eventId, createdAt] as const] : [];
    }),
  );
  const nextCreatedAt = next.map((event) => {
    const eventId = readTranscriptEventId(event);
    return (
      (eventId ? storedCreatedAtByEventId.get(eventId) : undefined) ??
      readEventTimestamp(event) ??
      Date.now()
    );
  });
  const idempotencyMutation = prepareIncrementalSuffixIdempotencyMutation({
    database,
    expectedRows,
    next,
    resolved,
    startSeq,
  });
  const projectionWasHealthy = !sessionTranscriptIndexNeedsReconcile(
    database.db,
    resolved.sessionId,
  );
  const suffix = { expectedRows, next, nextCreatedAt, prefixLength: 0, startSeq };
  const prepareReconciledMutation = (): SqliteTranscriptSuffixMutationPlan => {
    return {
      ...suffix,
      incremental: {
        projectionWasHealthy: false,
        removedMessageIds: [],
        retainedActiveCount: 0,
        ...idempotencyMutation,
      },
      nextProjection: {
        activeMessageCount: 0,
        activeRows: [],
        indexedSeq: startSeq - 1,
        leafEventId: null,
      },
    };
  };
  if (!projectionWasHealthy) {
    return prepareReconciledMutation();
  }
  const anchorId =
    parseSessionTranscriptTreeEntry(next[0])?.parentId ??
    parseSessionTranscriptTreeEntry(expectedTail[localPrefixLength])?.parentId ??
    null;
  const anchor = anchorId
    ? executeSqliteQueryTakeFirstSync(
        database.db,
        selectActiveTranscriptIdentityRows(database)
          .select(["active.active_position", "identity.event_id"])
          .where("identity.session_id", "=", resolved.sessionId)
          .where("identity.event_id", "=", anchorId)
          .where("identity.seq", "<", startSeq),
      )
    : undefined;
  const knownRelativeIds = new Set(anchorId ? [anchorId] : []);
  const suffixRedirectsOutsideProjection = next.some((event) => {
    const treeEntry = parseSessionTranscriptTreeEntry(event);
    if (!treeEntry) {
      return false;
    }
    const redirectsOutside =
      treeEntry.parentId === null ||
      !knownRelativeIds.has(treeEntry.parentId) ||
      (isSessionTranscriptLeafControl(event) &&
        treeEntry.appendParentId !== null &&
        !knownRelativeIds.has(treeEntry.appendParentId));
    knownRelativeIds.add(treeEntry.id);
    return redirectsOutside;
  });
  const changedEventWasActive = executeSqliteQueryTakeFirstSync(
    database.db,
    db
      .selectFrom("session_transcript_active_events")
      .select("event_seq")
      .where("session_id", "=", resolved.sessionId)
      .where("event_seq", "=", startSeq),
  );
  if (!changedEventWasActive || !anchorId || !anchor || suffixRedirectsOutsideProjection) {
    return prepareReconciledMutation();
  }
  const retainedActiveCount = anchor.active_position + 1;
  const activeSuffixRows = executeSqliteQuerySync(
    database.db,
    selectActiveTranscriptIdentityRows(database)
      .select(["active.message_position", "identity.event_id"])
      .where("identity.session_id", "=", resolved.sessionId)
      .where("active.active_position", ">=", retainedActiveCount)
      .limit(SYNC_REBUILD_MAX_ROWS + 1),
  ).rows;
  if (activeSuffixRows.length > SYNC_REBUILD_MAX_ROWS) {
    throw new Error(
      `Transcript active suffix exceeds synchronous planning row limit for ${resolved.sessionId}`,
    );
  }
  const removedMessageIds = activeSuffixRows.flatMap((row) =>
    row.message_position === null ? [] : [row.event_id],
  );
  const retainedMessagePosition = executeSqliteQueryTakeFirstSync(
    database.db,
    db
      .selectFrom("session_transcript_active_events")
      .select("message_position")
      .where("session_id", "=", resolved.sessionId)
      .where("active_position", "<", retainedActiveCount)
      .where("message_position", "is not", null)
      .orderBy("active_position", "desc")
      .limit(1),
  )?.message_position;
  const retainedMessageCount =
    retainedMessagePosition === null || retainedMessagePosition === undefined
      ? 0
      : retainedMessagePosition + 1;
  const syntheticAnchor = { type: "custom", id: anchorId, parentId: null };
  const projectionEvents = [syntheticAnchor, ...next];
  const projectionSeqs = projectionEvents.map((_event, index) => startSeq + index - 1);
  const projectionCreatedAt = [Date.now(), ...nextCreatedAt];
  const relativeProjection = prepareTranscriptIndexProjection(
    projectionEvents,
    projectionSeqs,
    projectionCreatedAt,
  );
  const activeRows: SessionTranscriptIndexProjection["activeRows"] = [];
  for (const row of relativeProjection.activeRows) {
    if (row.eventSeq < startSeq) {
      continue;
    }
    activeRows.push({
      ...row,
      activePosition: retainedActiveCount + activeRows.length,
      messagePosition:
        row.messagePosition === null ? null : retainedMessageCount + row.messagePosition,
    });
  }
  const addedMessages = activeRows.filter((row) => row.messagePosition !== null).length;
  return {
    ...suffix,
    incremental: {
      projectionWasHealthy,
      removedMessageIds,
      retainedActiveCount,
      ...idempotencyMutation,
    },
    nextProjection: {
      activeMessageCount: retainedMessageCount + addedMessages,
      activeRows,
      indexedSeq: next.length > 0 ? startSeq + next.length - 1 : startSeq - 1,
      leafEventId: relativeProjection.leafEventId,
    },
  };
}

function prepareSqliteTranscriptSuffixMutation(
  database: OpenClawAgentDatabase,
  resolved: ResolvedTranscriptScope,
  expectedEvents: readonly TranscriptEvent[],
  nextEvents: readonly TranscriptEvent[],
  persistedPrefixLength = 0,
  expectedMutationAt?: number | null,
  eventsStartAtPersistedPrefix = false,
  retainedCustomDataIds: readonly string[] = [],
): SqliteTranscriptSuffixMutationPlan {
  if (persistedPrefixLength > 0 || eventsStartAtPersistedPrefix) {
    const plan = prepareIncrementalTranscriptSuffixMutation(
      database,
      resolved,
      expectedEvents,
      nextEvents,
      persistedPrefixLength,
      expectedMutationAt,
      eventsStartAtPersistedPrefix,
      retainedCustomDataIds,
    );
    return { ...plan, retainedCustomDataIds };
  }
  return prepareFullTranscriptSuffixMutation(database, resolved, expectedEvents, nextEvents);
}

export function replaceSqliteTranscriptSuffixInTransaction(
  database: OpenClawAgentDatabase,
  resolved: ResolvedTranscriptScope,
  input: {
    expectedEvents: readonly TranscriptEvent[];
    nextEvents: readonly TranscriptEvent[];
    persistedPrefixLength?: number;
    expectedMutationAt?: number | null;
    eventsStartAtPersistedPrefix?: boolean;
    retainedCustomDataIds?: readonly string[];
  },
  projection: {
    scheduleProjectionReconcile?: boolean;
    onProjectionReconcileNeeded?: () => void;
  } = {},
): void {
  const db = getSessionKysely(database.db);
  const plan = prepareSqliteTranscriptSuffixMutation(
    database,
    resolved,
    input.expectedEvents,
    input.nextEvents,
    input.persistedPrefixLength,
    input.expectedMutationAt,
    input.eventsStartAtPersistedPrefix,
    input.retainedCustomDataIds,
  );
  const retainedCustomDataIds = plan.retainedCustomDataIds ?? [];
  if (plan.expectedRows.length === 0 && plan.next.length === 0) {
    return;
  }
  const priorWorkspace = preparePriorWorkspaceRewriteInTransaction(database, resolved);

  const projectionIsHealthy =
    plan.incremental?.projectionWasHealthy ??
    !sessionTranscriptIndexNeedsReconcile(database.db, resolved.sessionId);
  const suffixIdentityKeys = new Map(
    plan.incremental?.suffixIdentityKeys ??
      executeSqliteQuerySync(
        database.db,
        db
          .selectFrom("transcript_event_identities")
          .select(["event_id", "message_idempotency_key"])
          .where("session_id", "=", resolved.sessionId)
          .where("seq", ">=", plan.startSeq),
      ).rows.map((row) => [row.event_id, row.message_idempotency_key] as const),
  );
  const insertEvents = plan.incremental ? plan.next : plan.next.slice(plan.prefixLength);
  const insertCreatedAt = plan.incremental
    ? plan.nextCreatedAt
    : plan.nextCreatedAt.slice(plan.prefixLength);
  const retainedIdempotencyKeys = new Set(
    insertEvents.flatMap((event) => {
      const eventId = readTranscriptEventId(event);
      const storedKey = eventId ? suffixIdentityKeys.get(eventId) : undefined;
      const nextKey = isRecord(event) ? readMessageIdempotencyKey(event.message) : null;
      return storedKey && storedKey === nextKey ? [storedKey] : [];
    }),
  );

  isolateTranscriptRows(database.db, resolved.sessionId, {
    firstSeq: plan.startSeq,
    removed: "projection",
  });
  dropTranscriptGaps(database.db, resolved.sessionId, plan.startSeq);
  const stagedData = stageRetainedTranscriptData(
    database,
    resolved.sessionId,
    plan.expectedRows,
    insertEvents,
    retainedCustomDataIds,
  );
  withSqliteDatabaseWriteScope(database.db, [sqliteSessionIdWriteScope(resolved.sessionId)], () =>
    executeSqliteQuerySync(
      database.db,
      db
        .deleteFrom("transcript_events")
        .where("session_id", "=", resolved.sessionId)
        .where("seq", ">=", plan.startSeq)
        .$if(stagedData !== undefined, (query) => query.where("seq", "<", stagedData!.startSeq)),
    ),
  );
  insertTranscriptRowsWithoutProjectionInTransaction(
    database,
    resolved.sessionId,
    insertEvents.map((event, index) => {
      const seq = plan.startSeq + index;
      const createdAt = insertCreatedAt[index] ?? Date.now();
      const eventId = readTranscriptEventId(event);
      const storedKey = eventId ? suffixIdentityKeys.get(eventId) : undefined;
      const nextKey = isRecord(event) ? readMessageIdempotencyKey(event.message) : null;
      const storedEventSeq = stagedData?.sources.get(index);
      const row: {
        event: TranscriptEvent;
        seq: number;
        createdAt: number;
        storedEventSeq?: number;
        messageIdempotencyKey?: string;
      } = { event, seq, createdAt };
      if (storedEventSeq !== undefined) {
        row.storedEventSeq = storedEventSeq;
      }
      if (storedKey && storedKey === nextKey) {
        row.messageIdempotencyKey = storedKey;
      }
      return row;
    }),
    retainedIdempotencyKeys,
  );
  dropTranscriptGaps(
    database.db,
    resolved.sessionId,
    readNextTranscriptSeq(database, resolved.sessionId),
  );
  pruneTranscriptReactionsInTransaction(database, resolved, [...suffixIdentityKeys.keys()]);
  if (stagedData) {
    withSqliteDatabaseWriteScope(database.db, [sqliteSessionIdWriteScope(resolved.sessionId)], () =>
      executeSqliteQuerySync(
        database.db,
        db
          .deleteFrom("transcript_events")
          .where("session_id", "=", resolved.sessionId)
          .where("seq", ">=", stagedData.startSeq),
      ),
    );
  }

  const removedIdempotencyKeys = new Set(
    [...suffixIdentityKeys.values()].filter(
      (key): key is string => key !== null && !retainedIdempotencyKeys.has(key),
    ),
  );
  const replacementByIdempotencyKey = plan.incremental
    ? new Map(plan.incremental.replacementByIdempotencyKey)
    : new Map<string, string>();
  if (!plan.incremental && removedIdempotencyKeys.size > 0) {
    const unownedPrefixRows = executeSqliteQuerySync(
      database.db,
      db
        .selectFrom("transcript_event_identities as identity")
        .innerJoin("transcript_events as event", (join) =>
          join
            .onRef("event.session_id", "=", "identity.session_id")
            .onRef("event.seq", "=", "identity.seq"),
        )
        .select([
          transcriptEventNavigationSql(database.db, "event").as("event_json"),
          "identity.event_id",
        ])
        .where("identity.session_id", "=", resolved.sessionId)
        .where("identity.seq", "<", plan.startSeq)
        .where("identity.message_idempotency_key", "is", null)
        .orderBy("identity.seq", "desc"),
    ).rows;
    for (const row of unownedPrefixRows) {
      // SAFETY: persisted transcript rows are JSON objects written by the canonical event store.
      const event = JSON.parse(row.event_json) as { message?: unknown };
      const key = readMessageIdempotencyKey(event.message);
      if (key && removedIdempotencyKeys.has(key) && !replacementByIdempotencyKey.has(key)) {
        replacementByIdempotencyKey.set(key, row.event_id);
      }
    }
  }
  const mayRewriteSharedRows =
    replacementByIdempotencyKey.size > 0 && mayShareTranscript(database.db, resolved.sessionId);
  if (mayRewriteSharedRows) {
    isolateTranscriptEvents(
      database.db,
      resolved.sessionId,
      executeSqliteQuerySync(
        database.db,
        db
          .selectFrom("transcript_event_identities")
          .select("seq")
          .where("session_id", "=", resolved.sessionId)
          .where("event_id", "in", sqliteStringSet([...replacementByIdempotencyKey.values()])),
      ).rows.map((row) => row.seq),
    );
  }
  for (const [key, replacementEventId] of replacementByIdempotencyKey) {
    withSqliteDatabaseWriteScope(database.db, [sqliteSessionIdWriteScope(resolved.sessionId)], () =>
      executeSqliteQuerySync(
        database.db,
        db
          .updateTable("transcript_event_identities")
          .set({ message_idempotency_key: key })
          .where("session_id", "=", resolved.sessionId)
          .where("event_id", "=", replacementEventId)
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom("transcript_event_identities as owner")
                  .select("owner.event_id")
                  .where("owner.session_id", "=", resolved.sessionId)
                  .where("owner.message_idempotency_key", "=", key),
              ),
            ),
          ),
      ),
    );
  }

  const previousGeneration = readTranscriptGenerationInTransaction(database, resolved.sessionId);
  const generation = rotateTranscriptGenerationInTransaction(database, resolved.sessionId);
  priorWorkspace?.commit(generation, {
    previous: plan.expectedRows.map((row) => ({
      id: readTranscriptEventId(JSON.parse(row.eventJson)) ?? null,
      seq: row.seq,
    })),
    next: insertEvents.map((event, index) => ({
      id: readTranscriptEventId(event) ?? null,
      seq: plan.startSeq + index,
      message: hasTranscriptMessage(event),
    })),
    unchangedBeforeSeq: plan.startSeq,
  });
  if (projectionIsHealthy) {
    replaceSessionTranscriptIndexSuffixInTransaction(database.db, resolved.sessionId, {
      unchangedBeforeSeq: plan.startSeq,
      ...(plan.previousProjection ? { previous: plan.previousProjection } : {}),
      next: plan.nextProjection,
      ...(plan.incremental
        ? {
            removedMessageIds: plan.incremental.removedMessageIds,
            retainedActiveCount: plan.incremental.retainedActiveCount,
          }
        : {}),
    });
  } else {
    markSessionTranscriptIndexDirtyInTransaction(database.db, resolved.sessionId);
    projection.onProjectionReconcileNeeded?.();
    scheduleTranscriptProjectionReconcile(database, resolved.sessionId, true, projection);
  }
  touchTranscriptMutationInTransaction(database, resolved.sessionId, {
    projectionReady: projectionIsHealthy,
    unchangedPrefix: previousGeneration
      ? { previousGeneration, firstChangedSeq: plan.startSeq }
      : undefined,
    destructiveRewrite: plan.expectedRows.length > 0,
  });
}
