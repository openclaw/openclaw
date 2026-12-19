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
  createSqliteQueryCache,
  iterateSqliteQuerySync,
  prepareSqliteQueryIterator,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { NESTED_TOOL_ACTIVITY_CUSTOM_TYPE } from "../../sessions/nested-tool-activity.js";
import type { OpenClawAgentReadOnlyDatabase } from "../../state/openclaw-agent-db-readonly.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { readSessionEntryIdentity } from "./session-accessor.sqlite-entry-read.js";
import { readTranscriptIdentityByEventId } from "./session-accessor.sqlite-read.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import {
  loadTranscriptSuffixEventsBoundedFromDatabase,
  readPreviousIndexedTranscriptEventSync,
} from "./session-accessor.sqlite-suffix-read.js";
import { resolveTranscriptMessageAppendParent } from "./session-accessor.sqlite-transcript-parent.js";
import { readTranscriptContextVersionInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import type { SessionTranscriptRuntimeTarget } from "./session-accessor.types.js";
import { readWithCanonicalSessionAdmission } from "./session-canonical-key.js";
import { assertSessionTranscriptHot } from "./session-cold-storage-state.js";
import type {
  SessionTranscriptMaintenanceRead,
  SessionTranscriptMaintenanceFacts,
} from "./session-transcript-hydration.types.js";
import { selectTranscriptMaintenanceSuffix } from "./session-transcript-maintenance-suffix.js";
import { resolveSqliteSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import {
  readTranscriptReportEvent,
  readTranscriptReportEvents,
  readTranscriptReportNavigation,
} from "./session-transcript-report-read.js";
import { transcriptEventJsonSql } from "./transcript-payload.js";

const getMaintenanceSuffixReader = createSqliteQueryCache((db: EngineConnection) =>
  prepareSqliteQueryIterator<
    { sessionId: string; after: number; through: number },
    { event_json: string | null; message_report?: string | null }
  >(db, (parameter) =>
    getSessionKysely(db)
      .selectFrom("transcript_events")
      .select((eb) => {
        const body = transcriptEventJsonSql(db);
        if (isPostgresSqlConnection(db)) {
          return [body.as("event_json")];
        }
        const compressedMessage = eb.and([
          eb("event_json", "is", null),
          eb("navigation_last_type", "=", "message"),
          eb("navigation_json", "is not", null),
        ]);
        return [
          eb.case().when(compressedMessage).then(null).else(body).end().as("event_json"),
          eb
            .case()
            .when(compressedMessage)
            .then(jsonExtractText(db, eb.ref("navigation_json"), "report"))
            .else(null)
            .end()
            .as("message_report"),
        ];
      })
      .where(
        "session_id",
        "=",
        parameter((params) => params.sessionId),
      )
      .where(
        "seq",
        ">",
        parameter((params) => params.after),
      )
      .where(
        "seq",
        "<=",
        parameter((params) => params.through),
      )
      .orderBy("seq", "asc")
      .limit(257),
  ),
);

export function readSessionTranscriptMaintenance(
  database: OpenClawAgentReadOnlyDatabase,
  target: SessionTranscriptRuntimeTarget,
  request: SessionTranscriptMaintenanceRead,
): SessionTranscriptMaintenanceFacts {
  if (request.operation === "custom-branch" || request.operation === "code-mode-store") {
    return readWithCanonicalSessionAdmission(database, () =>
      runSqliteReadSnapshotSync(database.db, () => {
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
          version.rawSeq !== null &&
          checkpoint.rawSeq <= version.rawSeq
        ) {
          const rows =
            checkpoint.rawSeq === version.rawSeq
              ? []
              : getMaintenanceSuffixReader(database.db)({
                  sessionId: target.sessionId,
                  after: checkpoint.rawSeq,
                  through: version.rawSeq,
                });
          events = selectTranscriptMaintenanceSuffix(
            (function* () {
              for (const row of rows) {
                if (row.event_json === null) {
                  const report = row.message_report;
                  yield {
                    messageReport: report == null ? undefined : (JSON.parse(report) as unknown),
                    bytes: (report?.length ?? 0) * 2,
                  };
                } else {
                  yield {
                    event: JSON.parse(row.event_json) as unknown,
                    bytes: row.event_json.length * 2,
                  };
                }
              }
            })(),
            checkpoint,
            request.leafEntryId,
            customType,
          );
        }
        const incremental = events !== undefined;
        if (!events) {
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
      }),
    );
  }
  if (request.operation === "previous") {
    return {
      kind: "transcript-maintenance",
      previous: readPreviousIndexedTranscriptEventSync(target, request.beforeSeq, {
        readOnly: true,
      })?.event,
    };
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
              lifecycleRevision: readSessionEntryIdentity(database, target.sessionKey)
                ?.lifecycleRevision,
              appendParentId: resolveTranscriptMessageAppendParent(database, target.sessionId, {}),
            },
      { databaseLabel: database.path, operationLabel: "session transcript maintenance read" },
    ),
  );
}
