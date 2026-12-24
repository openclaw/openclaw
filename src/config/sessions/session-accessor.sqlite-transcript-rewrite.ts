import { engineGreatest } from "../../infra/database-engine/scalar.js";
import { executeSqliteQuerySync, prepareSqliteQuerySync } from "../../infra/kysely-sync.js";
import { carryTranscriptUsageAcrossRewriteInTransaction } from "../../infra/session-cost-usage-write-through.js";
import {
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { preparePriorWorkspaceRewriteInTransaction } from "./session-accessor.sqlite-prior-workspace.js";
import { readTranscriptEventId } from "./session-accessor.sqlite-read.js";
import { getSessionKysely, type ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import type { TranscriptRewriteOptions } from "./session-accessor.sqlite-transcript-rewrite.types.js";
import {
  readTranscriptMutationStateInTransaction,
  recordTranscriptReplacementMutation,
  rotateTranscriptGenerationInTransaction,
  touchTranscriptMutationInTransaction,
} from "./session-accessor.sqlite-transcript-state.js";
import { rewriteSessionActorContextStats } from "./session-actor-context-metadata.js";
import { retainSessionActorDeferredRewrite } from "./session-actor-transaction.js";
import { withSessionActorTranscriptRewrite } from "./session-actor-transcript-publication.worker.js";
import { modelContextPageWriteScope } from "./session-model-context-pages.js";
import { SqliteTranscriptMutationConflictError } from "./session-mutation-conflict-error.js";
import {
  createSessionTranscriptActiveFactsInserter,
  type SessionTranscriptActiveFactsRow,
} from "./session-transcript-active-facts.js";
import {
  createSessionTranscriptFtsInserter,
  deleteSessionTranscriptFtsRowsInTransaction,
} from "./session-transcript-fts.js";
import {
  markSessionTranscriptIndexDirtyInTransaction,
  sessionTranscriptIndexNeedsReconcile,
  shouldRebuildSessionTranscriptIndexSynchronously,
} from "./session-transcript-index.js";
import { reconcileRewrittenTranscriptIndex } from "./session-transcript-reconcile.js";
import {
  transcriptRewritePreservesAdmission,
  transcriptRewriteProjectionEffect,
  type TranscriptSearchChange,
} from "./session-transcript-rewrite-effects.js";
import { canonicalizeTranscriptEventMedia } from "./transcript-event-media.js";
import {
  clearSessionTranscriptActiveFacts,
  createTranscriptPayloadUpdater,
  prepareTranscriptPayload,
  transcriptEventJsonSql,
  transcriptSerializedBytes,
} from "./transcript-payload.js";

export function rewriteSqliteTranscriptEventRowsInTransaction(
  database: OpenClawAgentDatabase,
  resolved: ResolvedTranscriptScope,
  rows: readonly {
    event: TranscriptEvent;
    expectedEventJson: string;
    seq: number;
  }[],
  options: TranscriptRewriteOptions = {},
): string | undefined {
  if (rows.length === 0) {
    return undefined;
  }
  const writeScopes = new Set([resolved.sessionKey, sqliteSessionIdWriteScope(resolved.sessionId)]);
  let firstChangedSeq = Infinity;
  const rewrites = rows.map((row) => {
    firstChangedSeq = Math.min(firstChangedSeq, row.seq);
    writeScopes.add(modelContextPageWriteScope(resolved.sessionId, row.seq));
    const eventJson = JSON.stringify(canonicalizeTranscriptEventMedia(row.event));
    return {
      ...row,
      eventJson,
      payload: options.legacyTextStorage
        ? undefined
        : prepareTranscriptPayload(database.db, eventJson),
    };
  });
  const searchChanges = new Map<
    number,
    TranscriptSearchChange & { active?: SessionTranscriptActiveFactsRow }
  >();
  const projectionReady =
    (options.projectionCurrent ||
      !sessionTranscriptIndexNeedsReconcile(database.db, resolved.sessionId)) &&
    rewrites.every((row) => {
      const effect = transcriptRewriteProjectionEffect(row.expectedEventJson, row.eventJson);
      if (effect === "unchanged") {
        return true;
      }
      if (effect === "rebuild" || options.legacyTextStorage) {
        return false;
      }
      searchChanges.set(row.seq, effect);
      return true;
    });
  const projectionUnchanged = projectionReady && searchChanges.size === 0;
  const refreshSearch = projectionReady && searchChanges.size > 0;
  const rebuildSynchronously =
    !options.legacyTextStorage &&
    !projectionReady &&
    shouldRebuildSessionTranscriptIndexSynchronously(database.db, resolved.sessionId);
  const admissionUnchanged = rewrites.every((row) =>
    transcriptRewritePreservesAdmission(row.expectedEventJson, row.eventJson),
  );
  const run = () =>
    withSqliteDatabaseWriteScope(database.db, [...writeScopes], () => {
      const priorWorkspace =
        admissionUnchanged || options.legacyTextStorage
          ? undefined
          : preparePriorWorkspaceRewriteInTransaction(database, resolved);
      const db = getSessionKysely(database.db);
      const captureGeneration =
        options.previousGeneration == null && !admissionUnchanged && !options.legacyTextStorage;
      let previousGeneration = options.previousGeneration;
      const rewrite = prepareSqliteQuerySync<
        (typeof rewrites)[number],
        { generation?: string | null; created_at?: number; context_eligible?: number | null }
      >(database.db, (parameter) =>
        db
          .updateTable("transcript_events")
          .set(
            options.legacyTextStorage
              ? { event_json: parameter((row) => row.eventJson) }
              : {
                  event_json: parameter((row) => row.payload!.event_json),
                  event_zstd: parameter((row) => row.payload!.event_zstd),
                  event_utf8_bytes: parameter((row) => row.payload!.event_utf8_bytes),
                  navigation_json: parameter((row) => row.payload!.navigation_json),
                  navigation_type: parameter((row) => row.payload!.navigation_type),
                  navigation_custom_type: parameter((row) => row.payload!.navigation_custom_type),
                  navigation_display: parameter((row) => row.payload!.navigation_display),
                  message_role: parameter((row) => row.payload!.message_role),
                  navigation_last_type: parameter((row) => row.payload!.navigation_last_type),
                  navigation_last_custom_type: parameter(
                    (row) => row.payload!.navigation_last_custom_type,
                  ),
                  navigation_valid: parameter((row) => row.payload!.navigation_valid),
                },
          )
          .where("session_id", "=", resolved.sessionId)
          .where(
            "seq",
            "=",
            parameter((row) => row.seq),
          )
          .where(
            options.legacyTextStorage ? "event_json" : transcriptEventJsonSql(database.db),
            "=",
            parameter((row) => row.expectedEventJson),
          )
          .$if(refreshSearch, (query) =>
            query.returning([
              "created_at",
              db
                .selectFrom("session_transcript_active_events")
                .select((eb) => eb.fn.coalesce("context_eligible", eb.val(1)).as("eligible"))
                .where("session_id", "=", resolved.sessionId)
                .where(
                  "event_seq",
                  "=",
                  parameter((row) => row.seq),
                )
                .as("context_eligible"),
            ]),
          )
          .$if(captureGeneration, (query) =>
            query.returning((eb) =>
              eb
                .case()
                .when("seq", "=", firstChangedSeq)
                .then(
                  eb
                    .selectFrom("transcript_rewrite_watermarks")
                    .select("generation")
                    .where("session_id", "=", resolved.sessionId),
                )
                .else(null)
                .end()
                .as("generation"),
            ),
          ),
      );
      for (const row of rewrites) {
        const result = rewrite(row);
        if (
          captureGeneration || refreshSearch
            ? result.rows.length !== 1
            : result.numAffectedRows !== 1n
        ) {
          throw new SqliteTranscriptMutationConflictError(resolved.sessionId);
        }
        const stored = result.rows[0];
        previousGeneration ??= stored?.generation;
        if (row.payload) {
          clearSessionTranscriptActiveFacts(database.db, resolved.sessionId, row.seq);
          const change = searchChanges.get(row.seq);
          if (change && stored?.context_eligible != null) {
            change.active = {
              eventSeq: row.seq,
              contextEligible: stored.context_eligible,
              facts: {
                payload: row.payload,
                serializedBytes: transcriptSerializedBytes(database.db, row.eventJson),
              },
            };
            if (change.entry && !Number.isFinite(change.entry.timestamp)) {
              change.entry.timestamp = stored.created_at!;
            }
          }
        }
      }
      if (refreshSearch) {
        const active = [...searchChanges.values()].filter((change) => change.active);
        if (active.length) {
          createSessionTranscriptActiveFactsInserter(
            database.db,
            resolved.sessionId,
          )(active.map((change) => change.active!));
          deleteSessionTranscriptFtsRowsInTransaction(database.db, resolved.sessionId, {
            messageIds: active.map((change) => change.messageId),
          });
          createSessionTranscriptFtsInserter(
            database.db,
            resolved.sessionId,
          )(active.flatMap((change) => change.entry ?? []));
        }
      }
      rewriteSessionActorContextStats(database, resolved, rewrites, projectionReady);
      if (admissionUnchanged && !options.legacyTextStorage) {
        // Metadata edits keep the generation but can change the byte count of any earlier page.
        executeSqliteQuerySync(
          database.db,
          db
            .updateTable("transcript_rewrite_watermarks")
            .set((eb) => ({
              updated_at: engineGreatest(database.db, [
                eb.val(Date.now()),
                eb("updated_at", "+", 1),
              ]),
            }))
            .where("session_id", "=", resolved.sessionId),
        );
      }
      const generation = admissionUnchanged
        ? undefined
        : rotateTranscriptGenerationInTransaction(database, resolved.sessionId);
      if (generation && previousGeneration && !options.legacyTextStorage) {
        carryTranscriptUsageAcrossRewriteInTransaction(
          database.db,
          resolved,
          { previous: previousGeneration, next: generation },
          rewrites,
        );
      }
      if (
        priorWorkspace &&
        generation &&
        rewrites.every(
          (row) =>
            readTranscriptEventId(JSON.parse(row.expectedEventJson)) ===
            readTranscriptEventId(row.event),
        )
      ) {
        priorWorkspace.commit(generation);
      }
      if (!projectionReady) {
        if (options.legacyTextStorage) {
          markSessionTranscriptIndexDirtyInTransaction(database.db, resolved.sessionId);
        } else {
          reconcileRewrittenTranscriptIndex(database, resolved.sessionId, rebuildSynchronously);
        }
      }
      const unchangedPrefix =
        previousGeneration && generation ? { previousGeneration, firstChangedSeq } : undefined;
      if (options.touchMutation !== false) {
        touchTranscriptMutationInTransaction(database, resolved.sessionId, {
          projectionReady: projectionReady || rebuildSynchronously,
          forwardSearchAppend: projectionUnchanged && admissionUnchanged,
          unchangedPrefix,
          destructiveRewrite: generation !== undefined,
        });
      } else if (generation && unchangedPrefix) {
        retainSessionActorDeferredRewrite(database, generation, unchangedPrefix);
      }
      return generation;
    });
  return projectionUnchanged && admissionUnchanged
    ? withSessionActorTranscriptRewrite(
        database,
        {
          sessionKey: resolved.sessionKey,
          sessionId: resolved.sessionId,
          rows: rewrites.map((row) => ({
            rawSeq: row.seq,
            event: JSON.parse(row.eventJson),
            serializedBytes: transcriptSerializedBytes(database.db, row.eventJson),
          })),
        },
        run,
      )
    : run();
}

export function updateSqliteTranscriptEventJsonInTransaction(
  database: OpenClawAgentDatabase,
  sessionId: string,
  updates: ReadonlyArray<{ seq: number; eventJson: string | (() => string) }>,
  options: { indexUnchanged?: boolean } = {},
): void {
  if (updates.length === 0) {
    return;
  }
  return withSqliteDatabaseWriteScope(database.db, [sqliteSessionIdWriteScope(sessionId)], () => {
    const priorWorkspace = preparePriorWorkspaceRewriteInTransaction(database, { sessionId });
    const rebuildSynchronously =
      !options.indexUnchanged &&
      shouldRebuildSessionTranscriptIndexSynchronously(database.db, sessionId);
    const update = createTranscriptPayloadUpdater(database.db, sessionId);
    for (const row of updates) {
      const eventJson = typeof row.eventJson === "string" ? row.eventJson : row.eventJson();
      update({ seq: row.seq, ...prepareTranscriptPayload(database.db, eventJson) });
    }
    const generation = rotateTranscriptGenerationInTransaction(database, sessionId);
    priorWorkspace?.commit(generation);
    if (!options.indexUnchanged) {
      reconcileRewrittenTranscriptIndex(database, sessionId, rebuildSynchronously);
    }
    recordTranscriptReplacementMutation(
      database,
      sessionId,
      readTranscriptMutationStateInTransaction(database, sessionId).updatedAt,
      { projectionReady: rebuildSynchronously, destructiveRewrite: true },
    );
  });
}
