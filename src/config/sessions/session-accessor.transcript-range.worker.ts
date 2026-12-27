import { toUSVString } from "node:util";
import { expressionBuilder, sql } from "kysely";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import {
  jsonLastStringValue,
  jsonNativeFieldsValid,
} from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import { SqliteJsonlReadBudgetExceededError } from "../../infra/sqlite-jsonl-budget-error.js";
import { assertSqliteJsonlReadBudget } from "../../infra/sqlite-jsonl-budget.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { readTranscriptInputRunId } from "../../sessions/user-turn-transcript.metadata.js";
import {
  selectMessageRows,
  selectActiveTranscriptIdentityRows,
} from "./session-accessor.sqlite-projection-read.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import type { TranscriptEntryAnchor, TranscriptTurnBoundary } from "./transcript-entry-anchor.js";
import {
  transcriptEventJsonSql,
  transcriptEventNavigationSql,
  transcriptEventRunIdSql,
  transcriptPredicateSql,
} from "./transcript-payload.js";

export type ClosedTranscriptTurnReadResult =
  | {
      kind: "ok";
      messages: AgentMessage[];
    }
  | {
      kind: "non-descendant" | "projection-unavailable" | "session-rebound" | "stale" | "too-large";
    };

function anchorsShareTarget(boundary: TranscriptTurnBoundary): boolean {
  const { admission, terminal } = boundary;
  return (
    admission.agentId === terminal.agentId &&
    admission.sessionId === terminal.sessionId &&
    admission.sessionKey === terminal.sessionKey &&
    admission.storePath === terminal.storePath &&
    admission.generation === terminal.generation
  );
}

function validateAnchorRow(
  anchor: TranscriptEntryAnchor,
  row:
    | {
        generation: string;
        message_position: number | null;
        parent_id: string | null;
        seq: number;
      }
    | undefined,
): boolean {
  return Boolean(
    row &&
    row.generation === anchor.generation &&
    row.seq === anchor.rawSeq &&
    row.parent_id === anchor.effectiveParentId &&
    row.message_position === anchor.activeMessagePosition,
  );
}

function validateTerminalAncestry(params: {
  database: Parameters<typeof getSessionKysely>[0];
  sessionId: string;
  admissionEntryId: string;
  terminalEntryId: string;
  terminalParentId: string | null;
  maxDepth: number;
}): "descendant" | "non-descendant" | "too-large" {
  if (params.terminalEntryId === params.admissionEntryId) {
    return "descendant";
  }
  if (!(params.maxDepth > 0)) {
    return "too-large";
  }
  if (params.terminalParentId === params.admissionEntryId) {
    return "descendant";
  }
  if (params.terminalParentId === null || params.terminalParentId === params.terminalEntryId) {
    return "non-descendant";
  }
  const db = getSessionKysely(params.database);
  const depthLimit = Math.ceil(params.maxDepth);
  const admissionIsSqlText = toUSVString(params.admissionEntryId) === params.admissionEntryId;
  const terminalIsSqlText = toUSVString(params.terminalEntryId) === params.terminalEntryId;
  const postgres = isPostgresSqlConnection(params.database);
  const ancestors = db.withRecursive("turn_ancestors", (query) =>
    query
      .selectFrom("transcript_event_identities")
      .select(["event_id", "parent_id"])
      .where("session_id", "=", params.sessionId)
      .where("event_id", "=", params.terminalParentId)
      .union(
        query
          .selectFrom("transcript_event_identities as identity")
          .innerJoin("turn_ancestors as previous", "identity.event_id", "previous.parent_id")
          .select(["identity.event_id", "identity.parent_id"])
          .where("identity.session_id", "=", params.sessionId)
          .$if(admissionIsSqlText, (parents) =>
            parents.where("previous.parent_id", "!=", params.admissionEntryId),
          )
          .$if(terminalIsSqlText, (parents) =>
            parents.where("identity.event_id", "!=", params.terminalEntryId),
          ),
      )
      .$if(!postgres, (parents) =>
        /* pg-sqlite-only: The !postgres branch bounds SQLite recursive CTEs. */
        parents.limit(Number.isSafeInteger(depthLimit) ? depthLimit : -1),
      ),
  );
  const bounded = postgres
    ? ancestors.selectFrom((eb) =>
        eb
          .selectFrom("turn_ancestors")
          .selectAll()
          .$if(Number.isSafeInteger(depthLimit), (parents) => parents.limit(depthLimit))
          .as("turn_ancestors"),
      )
    : ancestors.selectFrom("turn_ancestors");
  const ancestry = executeSqliteQueryTakeFirstSync(
    params.database,
    bounded.select((eb) => [
      eb.fn.countAll<number>().as("depth"),
      eb.fn
        .max(
          eb
            .case()
            .when(
              eb.and([
                postgres ? sql.lit(admissionIsSqlText) : eb.val(admissionIsSqlText ? 1 : 0),
                eb("parent_id", "=", params.admissionEntryId),
              ]),
            )
            .then(1)
            .else(0)
            .end(),
        )
        .as("found"),
    ]),
  )!;
  if (ancestry.depth >= depthLimit) {
    return "too-large";
  }
  return ancestry.found === 1 ? "descendant" : "non-descendant";
}

export function readClosedTranscriptTurnInDatabase(
  connection: EngineConnection,
  params: {
    boundary: TranscriptTurnBoundary;
    maxEvents: number;
    maxBytes: number;
  },
): ClosedTranscriptTurnReadResult {
  if (!anchorsShareTarget(params.boundary)) {
    return { kind: "session-rebound" };
  }
  const target = params.boundary.admission;
  return runSqliteReadSnapshotSync(
    connection,
    () => {
      const db = getSessionKysely(connection);
      const binding = executeSqliteQueryTakeFirstSync(
        connection,
        db
          .selectFrom("session_windows")
          .select(["session_id"])
          .where("session_id", "=", target.sessionId)
          .where("session_key", "=", target.sessionKey)
          .limit(1),
      );
      if (!binding) {
        return { kind: "session-rebound" } as const;
      }
      const frontier = executeSqliteQueryTakeFirstSync(
        connection,
        db
          .selectFrom("transcript_events")
          .select("seq")
          .where("session_id", "=", target.sessionId)
          .orderBy("seq", "desc")
          .limit(1),
      )?.seq;
      const projection = executeSqliteQueryTakeFirstSync(
        connection,
        db
          .selectFrom("session_transcript_index_state")
          .select(["indexed_seq", "needs_rebuild"])
          .where("session_id", "=", target.sessionId),
      );
      if (
        frontier === undefined ||
        !projection ||
        projection.needs_rebuild !== 0 ||
        projection.indexed_seq !== frontier
      ) {
        return { kind: "projection-unavailable" } as const;
      }
      const fields = expressionBuilder();
      const postgres = isPostgresSqlConnection(connection);
      const eventJson = transcriptEventJsonSql(connection, "event");
      const navigation = postgres
        ? fields
            .case()
            .when(jsonNativeFieldsValid(connection, eventJson))
            .then(eventJson)
            .else(
              fields.fn<string>("regexp_replace", [
                fields.fn<string>("replace", [
                  eventJson,
                  fields.val("\\\\"),
                  fields.val("\\u005c"),
                ]),
                fields.val(String.raw`\\u(0000|[dD][89a-fA-F][0-9a-fA-F]{2})`),
                fields.val("\ufffd"),
                fields.val("g"),
              ]),
            )
            .end()
        : transcriptEventNavigationSql(connection, "event");
      const role = transcriptPredicateSql(connection, "message_role", "event");
      const ownership = [
        role.as("role"),
        (postgres
          ? jsonLastStringValue(connection, navigation, ["message", "__openclaw", "runId"])
          : transcriptEventRunIdSql(connection, "event")
        ).as("runId"),
        fields
          .case()
          .when(role, "=", "user")
          .then(
            jsonLastStringValue(connection, navigation, [
              "message",
              "__openclaw",
              "steerTargetRunId",
            ]),
          )
          .end()
          .as("steerTargetRunId"),
      ] as const;
      const readAnchor = (anchor: TranscriptEntryAnchor) =>
        executeSqliteQueryTakeFirstSync(
          connection,
          selectActiveTranscriptIdentityRows({ db: connection })
            .innerJoin("transcript_rewrite_watermarks as rewrite", (join) =>
              join.onRef("rewrite.session_id", "=", "identity.session_id"),
            )
            .innerJoin("transcript_events as event", (join) =>
              join
                .onRef("event.session_id", "=", "identity.session_id")
                .onRef("event.seq", "=", "identity.seq"),
            )
            .select((eb) => [
              "identity.seq",
              "identity.parent_id",
              "active.message_position",
              "rewrite.generation",
              ...ownership,
              transcriptPredicateSql(connection, "navigation_type", "event").as("type"),
              anchor === params.boundary.terminal
                ? eb
                    .case()
                    .when("event.event_utf8_bytes", ">", params.maxBytes)
                    .then(eb.val(null))
                    .else(
                      jsonLastStringValue(connection, postgres ? navigation : eventJson, [
                        "message",
                        "openclawDelivery",
                        "replyToId",
                      ]),
                    )
                    .end()
                    .as("replyToId")
                : eb.val(null).as("replyToId"),
            ])
            .where("identity.session_id", "=", target.sessionId)
            .where("identity.event_id", "=", anchor.entryId)
            .limit(1),
        );
      const admissionRow = readAnchor(params.boundary.admission);
      const terminalRow = readAnchor(params.boundary.terminal);
      if (
        !validateAnchorRow(params.boundary.admission, admissionRow) ||
        !validateAnchorRow(params.boundary.terminal, terminalRow)
      ) {
        return { kind: "stale" } as const;
      }
      if (admissionRow?.type !== "message" || admissionRow.role !== "user") {
        return { kind: "stale" } as const;
      }
      const ancestry = validateTerminalAncestry({
        database: connection,
        sessionId: target.sessionId,
        admissionEntryId: params.boundary.admission.entryId,
        terminalEntryId: params.boundary.terminal.entryId,
        terminalParentId: terminalRow!.parent_id,
        maxDepth: params.maxEvents,
      });
      if (ancestry !== "descendant") {
        return { kind: ancestry } as const;
      }
      const start = target.activeMessagePosition;
      const end = params.boundary.terminal.activeMessagePosition;
      const database = { db: connection };
      let selected = selectMessageRows(database, target.sessionId, {
        start,
        endExclusive: end + 1,
      });
      const ownerOf = (row: {
        role: string | null;
        runId: string | null;
        steerTargetRunId: string | null;
      }) => readTranscriptInputRunId({ role: row.role, __openclaw: row });
      const writer = ownerOf(terminalRow!);
      if (writer && end > start + 1) {
        const moved = terminalRow?.role === "assistant" && terminalRow.replyToId;
        const positions = [start];
        const middle = selected
          .where("active.message_position", ">", start)
          .where("active.message_position", "<", end)
          .select(["active.message_position", ...ownership]);
        for (const row of iterateSqliteQuerySync(connection, middle)) {
          const owner = ownerOf(row);
          if (row.message_position !== null && (owner ? owner === writer : !moved)) {
            positions.push(row.message_position);
          }
        }
        positions.push(end);
        selected = selectMessageRows(database, target.sessionId, { positions });
      }
      try {
        assertSqliteJsonlReadBudget(
          connection,
          selected
            .clearOrderBy()
            .select(["event.event_json", "event.event_utf8_bytes"])
            .as("events"),
          params.maxBytes,
          "Closed transcript turn",
          { separatorBytes: 0, maxRows: params.maxEvents },
        );
      } catch (error) {
        if (error instanceof SqliteJsonlReadBudgetExceededError) {
          return { kind: "too-large" } as const;
        }
        throw error;
      }
      const rows = executeSqliteQuerySync(
        connection,
        selected.select(eventJson.as("event_json")),
      ).rows;
      const messages = rows.flatMap((row) => {
        const event = JSON.parse(row.event_json) as { message?: unknown; type?: unknown };
        return event.type === "message" && event.message ? [event.message as AgentMessage] : [];
      });
      return {
        kind: "ok",
        messages,
      } as const;
    },
    {
      databaseLabel: target.storePath,
      operationLabel: "session transcript accepted turn read",
    },
  );
}
