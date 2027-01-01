import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  CODE_MODE_STORE_CUSTOM_TYPE,
  collectCodeModeStoreWrites,
} from "../../agents/code-mode-session-store-replay.js";
import {
  jsonExtractText,
  jsonLastStringValue,
  jsonPathValue,
  jsonType,
} from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { NESTED_TOOL_ACTIVITY_CUSTOM_TYPE } from "../../sessions/nested-tool-activity.js";
import type { OpenClawAgentReadOnlyDatabase } from "../../state/openclaw-agent-db-readonly.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { readSessionEntryIdentity } from "./session-accessor.sqlite-entry-read.js";
import {
  readCurrentProjectionSnapshot,
  selectActiveTranscriptIdentityRows,
  selectActiveTranscriptMetadataRows,
} from "./session-accessor.sqlite-projection-read.js";
import { readTranscriptIdentityByEventId } from "./session-accessor.sqlite-read.js";
import {
  getSessionKysely,
  resolveSqliteTranscriptReadScope,
} from "./session-accessor.sqlite-scope.js";
import {
  loadTranscriptSuffixEventsBoundedFromDatabase,
  readPreviousIndexedTranscriptEventSync,
} from "./session-accessor.sqlite-suffix-read.js";
import {
  resolveTranscriptMessageAppendParent,
  readTranscriptNavigationEvents,
} from "./session-accessor.sqlite-transcript-parent.js";
import { readTranscriptContextVersionInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { selectTranscriptNavigationIdentity } from "./session-accessor.sqlite-transcript-state.queries.js";
import type { SessionTranscriptRuntimeTarget } from "./session-accessor.types.js";
import { readWithCanonicalSessionAdmission } from "./session-canonical-key.js";
import { assertSessionTranscriptHot } from "./session-cold-storage-state.js";
import { sameSessionTranscriptContextVersion } from "./session-transcript-context-version.js";
import type {
  SessionTranscriptMaintenanceRead,
  SessionTranscriptMaintenanceFacts,
} from "./session-transcript-hydration.types.js";
import {
  REWRITE_PAGE_ROWS,
  selectTranscriptMaintenanceSuffix,
  selectTranscriptRewritePage,
  resolveRewriteKeptTargets,
} from "./session-transcript-maintenance-suffix.js";
import { SessionTranscriptProjectionUnavailableError } from "./session-transcript-projection-error.js";
import {
  SessionTranscriptReadFenceError,
  resolveSqliteSessionTranscriptReadFence,
} from "./session-transcript-read-fence.js";
import {
  readIndexedCustomBranchSequences,
  readTranscriptReportEvent,
  readTranscriptReportEvents,
  readTranscriptReportNavigation,
} from "./session-transcript-report-read.js";
import { transcriptEventJsonSql } from "./transcript-payload.js";
import {
  getTranscriptControlParent,
  parseSessionTranscriptTreeEntry,
  scanSessionTranscriptTree,
} from "./transcript-tree.js";

function readKeptControlTarget(
  database: OpenClawAgentReadOnlyDatabase,
  sessionId: string,
  id: string,
) {
  const leaf = executeSqliteQueryTakeFirstSync(
    database.db,
    selectTranscriptNavigationIdentity(database, sessionId)
      .select("ti.seq")
      .select((eb) =>
        eb
          .exists(
            eb
              .selectFrom("transcript_event_identities as reset")
              .select("reset.seq")
              .whereRef("reset.session_id", "=", "ti.session_id")
              .where("reset.event_type", "=", "reset")
              .whereRef("reset.seq", "<", "ti.seq"),
          )
          .as("after_reset"),
      )
      .where("ti.event_id", "=", id)
      .where("ti.event_type", "=", "leaf"),
  );
  if (!leaf) {
    return undefined;
  }
  if (leaf.after_reset) {
    const tree = scanSessionTranscriptTree(
      readTranscriptNavigationEvents(database, sessionId, leaf.seq),
    );
    if (tree.hasInvalidLeafControl) {
      throw new Error("Invalid transcript rewrite selection");
    }
    return getTranscriptControlParent(tree.byId.get(id));
  }
  const control = parseSessionTranscriptTreeEntry(JSON.parse(leaf.event_json));
  if (control?.id !== id || control.leafId === undefined) {
    throw new Error("Invalid transcript rewrite selection");
  }
  return control.leafId;
}

export function readSessionTranscriptMaintenance(
  database: OpenClawAgentReadOnlyDatabase,
  target: SessionTranscriptRuntimeTarget,
  request: SessionTranscriptMaintenanceRead,
): SessionTranscriptMaintenanceFacts {
  if (request.operation === "custom-branch" || request.operation === "code-mode-store") {
    return readWithCanonicalSessionAdmission(database, () => {
      const diagnosticContext: { codeModeReplay?: string } = {};
      const read = () => {
        const fence = resolveSqliteSessionTranscriptReadFence({ database, ...target });
        assertSessionTranscriptHot(database.db, target.sessionId);
        const version = readTranscriptContextVersionInTransaction(database, target.sessionId);
        if (request.operation === "code-mode-store" && fence && version.rawSeq !== null) {
          version.rawSeq = Math.min(version.rawSeq, fence.beforeRawSeq - 1);
        }
        const customType =
          request.operation === "code-mode-store"
            ? CODE_MODE_STORE_CUSTOM_TYPE
            : request.customType;
        const checkpoint = request.operation === "code-mode-store" ? request.checkpoint : undefined;
        let events: Iterable<Record<string, unknown>> | undefined;
        if (
          checkpoint &&
          checkpoint.generation === version.generation &&
          checkpoint.rawSeq <= (version.rawSeq ?? -1)
        ) {
          const rows = iterateSqliteQuerySync(
            database.db,
            getSessionKysely(database.db)
              .selectFrom("transcript_events")
              .select(transcriptEventJsonSql(database.db).as("event_json"))
              .where("session_id", "=", target.sessionId)
              .where("seq", ">", checkpoint.rawSeq)
              .where("seq", "<=", version.rawSeq!)
              .orderBy("seq", "asc")
              .limit(257),
          );
          events = selectTranscriptMaintenanceSuffix(
            (function* () {
              for (const row of rows) {
                yield {
                  event: JSON.parse(row.event_json) as unknown,
                  bytes: row.event_json.length * 2,
                };
              }
            })(),
            checkpoint,
            request.leafEntryId,
            customType,
          );
          diagnosticContext.codeModeReplay =
            events === undefined ? "suffix-rejected" : "incremental";
        } else if (request.operation === "code-mode-store") {
          diagnosticContext.codeModeReplay = !checkpoint
            ? "no-checkpoint"
            : checkpoint.generation !== version.generation
              ? "generation-changed"
              : "checkpoint-out-of-range";
        }
        const incremental = events !== undefined;
        if (!events) {
          const indexedSequences = readIndexedCustomBranchSequences(
            database,
            target.sessionId,
            request.leafEntryId,
            customType,
            fence?.beforeRawSeq,
          );
          if (indexedSequences !== undefined) {
            const indexedEvents = readTranscriptReportEvents(
              database,
              target.sessionId,
              indexedSequences,
            );
            events =
              request.operation === "code-mode-store"
                ? indexedEvents
                : (function* () {
                    for (const event of indexedEvents) {
                      if (event.type === "custom" && event.customType === customType) {
                        yield event;
                      }
                    }
                  })();
          } else {
            const candidates = new Set<number>();
            const readNavigation = () =>
              readTranscriptReportNavigation(database, target.sessionId, fence?.beforeRawSeq, {
                type: customType,
                candidates,
              });
            if (request.operation === "code-mode-store" && !isPostgresSqlConnection(database.db)) {
              const sequences = readNavigation().customBranchSequences(
                request.leafEntryId,
                candidates,
              );
              if (sequences) {
                events = readTranscriptReportEvents(database, target.sessionId, sequences);
              }
            } else {
              events = readNavigation().readCustomBranch(request.leafEntryId, customType, (seq) =>
                candidates.has(seq)
                  ? readTranscriptReportEvent(database, target.sessionId, seq)
                  : undefined,
              );
            }
          }
        }
        return {
          kind: "transcript-maintenance" as const,
          version,
          ...(request.operation === "code-mode-store"
            ? {
                store: events
                  ? { writes: collectCodeModeStoreWrites(events, incremental), incremental }
                  : undefined,
              }
            : { events: events && [...events] }),
        };
      };
      return runSqliteReadSnapshotSync(database.db, read, { diagnosticContext });
    });
  }
  if (request.operation === "previous") {
    return {
      kind: "transcript-maintenance",
      previous: readPreviousIndexedTranscriptEventSync(target, request.beforeSeq, {
        readOnly: true,
      })?.event,
    };
  }
  if (request.operation === "rewrite") {
    return readWithCanonicalSessionAdmission(database, () => {
      const resolved = resolveSqliteTranscriptReadScope(target);
      const snapshot = readCurrentProjectionSnapshot(database, resolved, (projection) => {
        const { version, state } = projection;
        const fence = resolveSqliteSessionTranscriptReadFence({ database, ...resolved });
        if (fence && version.rawSeq !== null && version.rawSeq >= fence.beforeRawSeq) {
          throw new SessionTranscriptReadFenceError(
            "Transcript suffix crosses the current-turn admission fence",
          );
        }
        if (!sameSessionTranscriptContextVersion(request.version, version)) {
          throw new Error("Session transcript changed before rewrite preparation");
        }
        const anchor = executeSqliteQueryTakeFirstSync(
          database.db,
          selectActiveTranscriptIdentityRows(database)
            .select("active.active_position")
            .where("identity.session_id", "=", resolved.sessionId)
            .where("identity.event_id", "=", request.entryId),
        );
        if (!anchor) {
          throw new Error("Transcript rewrite entry is not on the selected path");
        }
        const start = anchor.active_position;
        const offset = Math.max(0, start - 1);
        const limit =
          Math.min(state.activeEventCount - start, REWRITE_PAGE_ROWS + 1) + start - offset;
        const rows = executeSqliteQuerySync(
          database.db,
          selectActiveTranscriptMetadataRows(database)
            .innerJoin("transcript_event_identities as identity", (join) =>
              join
                .onRef("identity.session_id", "=", "active.session_id")
                .onRef("identity.seq", "=", "active.event_seq"),
            )
            .select("identity.event_id as id")
            .where("active.session_id", "=", resolved.sessionId)
            .where("active.active_position", ">=", offset)
            .orderBy("active.active_position", "asc")
            .limit(limit),
        ).rows;
        if (rows.length !== limit || rows.some((row, i) => row.active_position !== offset + i)) {
          throw new Error("Transcript rewrite requires an indexed entry");
        }
        const { rewrite, omitted } = selectTranscriptRewritePage(
          rows
            .slice(start - offset)
            .map((row) => ({ id: row.id, seq: row.event_seq, bytes: row.serialized_bytes })),
          request.retainedIds,
          start > 0 ? rows[0]!.id : null,
        );
        const events = [
          ...readTranscriptReportEvents(
            database,
            resolved.sessionId,
            omitted.map((row) => row.seq),
          ),
        ];
        const keptTargets = resolveRewriteKeptTargets(request.firstKeptIds, events, (id) =>
          readKeptControlTarget(database, resolved.sessionId, id),
        );
        return {
          kind: "transcript-maintenance" as const,
          version,
          rewrite: { ...rewrite, keptTargets },
          events,
        };
      });
      if (snapshot.kind !== "value") {
        throw new SessionTranscriptProjectionUnavailableError(resolved.sessionId);
      }
      return snapshot.value;
    });
  }
  if (request.operation === "suffix") {
    return {
      kind: "transcript-maintenance",
      events: loadTranscriptSuffixEventsBoundedFromDatabase(
        database,
        target,
        request.startSeq,
        request,
      ),
    };
  }
  if (request.operation === "nested-activity") {
    return readWithCanonicalSessionAdmission(database, () =>
      runSqliteReadSnapshotSync(database.db, () => {
        const first = readTranscriptIdentityByEventId(
          database,
          target.sessionId,
          request.firstEntryId,
        );
        const last = readTranscriptIdentityByEventId(
          database,
          target.sessionId,
          request.lastEntryId,
        );
        if (!first || !last || first.seq > last.seq) {
          throw new Error("Accepted nested tool activity is no longer available");
        }
        const rows = iterateSqliteQuerySync(
          database.db,
          getSessionKysely(database.db)
            .selectFrom("transcript_events")
            .select(transcriptEventJsonSql(database.db).as("event_json"))
            .where("session_id", "=", target.sessionId)
            .where("seq", ">=", first.seq)
            .where("seq", "<=", last.seq)
            .$if(!isPostgresSqlConnection(database.db), (query) =>
              query.where((eb) => {
                const metadata = eb.ref("navigation_json");
                const navigation = jsonExtractText(database.db, metadata, "navigation");
                const model = jsonExtractText(database.db, metadata, "model");
                const members = getSessionKysely(database.db)
                  .fn<{ key: string }>("json_each", [navigation])
                  .as("member");
                const envelopeMembers = getSessionKysely(database.db)
                  .selectFrom(members)
                  .select((member) => member.fn.countAll<number>().as("count"))
                  .where("member.key", "in", ["type", "message"]);
                return eb
                  .case()
                  .when(
                    eb.and([
                      eb("event_json", "is", null),
                      eb("navigation_json", "is not", null),
                      eb(envelopeMembers, "=", 2),
                      eb(jsonPathValue(database.db, navigation, eb.val("$.type")), "=", "message"),
                      eb(jsonType(database.db, navigation, eb.val("$.message")), "=", "object"),
                    ]),
                  )
                  .then(
                    eb(
                      jsonLastStringValue(database.db, eb.fn.coalesce(model, eb.val("{}")), [
                        "message",
                        "customType",
                      ]),
                      "=",
                      NESTED_TOOL_ACTIVITY_CUSTOM_TYPE,
                    ),
                  )
                  .else(true)
                  .end();
              }),
            )
            .orderBy("seq", "asc"),
        );
        const events: TranscriptEvent[] = [];
        for (const row of rows) {
          const event: TranscriptEvent = JSON.parse(row.event_json);
          const message = asOptionalRecord(asOptionalRecord(event)?.message);
          if (
            message?.customType === NESTED_TOOL_ACTIVITY_CUSTOM_TYPE &&
            asOptionalRecord(message.details)?.scopeId === request.scopeId
          ) {
            events.push(event);
          }
        }
        return { kind: "transcript-maintenance" as const, events };
      }),
    );
  }
  return readWithCanonicalSessionAdmission(database, () =>
    runSqliteReadSnapshotSync(
      database.db,
      (): SessionTranscriptMaintenanceFacts =>
        request.operation === "identity"
          ? {
              kind: "transcript-maintenance",
              seq: readTranscriptIdentityByEventId(database, target.sessionId, request.eventId)
                ?.seq,
            }
          : {
              kind: "transcript-maintenance",
              version: readTranscriptContextVersionInTransaction(database, target.sessionId),
              rewrittenAt: executeSqliteQueryTakeFirstSync(
                database.db,
                getSessionKysely(database.db)
                  .selectFrom("transcript_rewrite_watermarks")
                  .select("updated_at")
                  .where("session_id", "=", target.sessionId),
              )?.updated_at,
              lifecycleRevision: readSessionEntryIdentity(database, target.sessionKey)
                ?.lifecycleRevision,
              appendParentId: resolveTranscriptMessageAppendParent(database, target.sessionId, {}),
            },
      { databaseLabel: database.path, operationLabel: "session transcript maintenance read" },
    ),
  );
}
