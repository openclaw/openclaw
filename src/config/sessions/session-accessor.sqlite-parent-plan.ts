import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sql, type RawBuilder } from "kysely";
import {
  extractToolCallsFromAssistant,
  isSyntheticMissingToolResult,
} from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import {
  jsonArrayElements,
  jsonNativeFieldsValid,
  jsonPathValue,
  jsonType,
} from "../../infra/database-engine/json-values.js";
import { iterateSqliteQuerySync } from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { resolveParentForkSourceTranscript } from "./session-accessor.sqlite-parent-fork.js";
import {
  prepareTranscriptEventReadQuery,
  readTranscriptEventAtSeqInTransaction,
} from "./session-accessor.sqlite-read.js";
import { readHotSessionTranscriptSnapshot } from "./session-cold-storage-state.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import { transcriptEventModelNavigationSql } from "./transcript-payload.js";

function parentForkIndexableSql(database: OpenClawAgentDatabase): RawBuilder<number | null> {
  const db = database.db;
  const event = sql.ref<string | null>("transcript_events.event_json");
  const navigation = sql.ref<string | null>("transcript_events.navigation_json");
  const navigationValid = sql.ref<number>("transcript_events.navigation_valid");
  const stringJsonType = isPostgresSqlConnection(db) ? "string" : "text";
  const type = jsonPathValue(db, event, sql.lit("$.type"));
  const fieldType = (path: string) => jsonType(db, event, sql.lit(path));
  const readableContent = (path: string) => {
    const contentType = fieldType(path);
    const content = jsonPathValue(db, event, sql.lit(path), "json");
    const elements = jsonArrayElements(
      db,
      sql`CASE WHEN ${contentType} = 'array' THEN ${content} ELSE '[]' END`,
    );
    const value = sql.ref<string>("value");
    const elementType = isPostgresSqlConnection(db) ? jsonType(db, value) : sql.ref<string>("type");
    return sql`CASE
      WHEN ${contentType} = ${stringJsonType} THEN 1
      WHEN ${contentType} = 'array' THEN CASE WHEN NOT EXISTS (
        SELECT 1 FROM ${elements}
        WHERE CASE WHEN ${elementType} = 'object'
          THEN CASE WHEN ${jsonType(db, value, sql.lit("$.type"))} = ${stringJsonType}
            THEN 0 ELSE 1 END
          ELSE 1 END
      ) THEN 1 ELSE 0 END
      ELSE 0 END`;
  };
  const messageContentValid = readableContent("$.message.content");
  const eventContentValid = readableContent("$.content");
  const messageRole = jsonPathValue(db, event, sql.lit("$.message.role"));
  const messageValid = sql`CASE ${messageRole}
    WHEN 'user' THEN ${messageContentValid}
    WHEN 'assistant' THEN ${messageContentValid}
    WHEN 'custom' THEN ${messageContentValid}
    WHEN 'toolResult' THEN CASE WHEN ${fieldType("$.message.content")} = 'array' THEN 1 ELSE 0 END
    WHEN 'bashExecution' THEN CASE WHEN (${fieldType("$.message.command")} = ${stringJsonType}
      AND ${fieldType("$.message.output")} = ${stringJsonType}) THEN 1 ELSE 0 END
    ELSE 1 END`;
  const classification = sql<number>`CASE
    WHEN ${navigation} IS NOT NULL THEN
      CASE WHEN ${jsonPathValue(db, navigation, sql.lit("$.report.kind"))} = 'canonical' THEN 1 ELSE 0 END
    WHEN ${navigationValid} = 0 OR ${event} IS NULL THEN 0
    WHEN ${type} IN ('compaction', 'branch_summary')
      AND (${fieldType("$.summary")} IS NULL
        OR ${fieldType("$.summary")} != ${stringJsonType}) THEN 0
    WHEN ${type} = 'message' AND ${messageValid} = 0 THEN 0
    WHEN ${type} = 'custom_message' AND ${eventContentValid} = 0 THEN 0
    ELSE 1 END`;
  return isPostgresSqlConnection(db)
    ? sql<number | null>`CASE WHEN ${jsonNativeFieldsValid(db, event)} THEN ${classification} END`
    : classification;
}

// Enumerable symbols survive the resolver's shallow normalization copies, but
// never enter transcript JSON. IDs cannot carry provenance: duplicates are legal.
const sourceSeq = Symbol("parent-fork-source-seq");
type PlannedRecord = Record<string, unknown> & { [sourceSeq]?: number };

function pick(record: Record<string, unknown>, keys: readonly string[]) {
  return Object.fromEntries(
    keys.filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]]),
  );
}

/** Retain navigation/classification/pairing facts, not historical bodies. */
function compact(
  event: TranscriptEvent,
  navigationValid: boolean,
  indexable: boolean,
): PlannedRecord | null {
  if (!isRecord(event)) {
    return null;
  }
  const entry = pick(event, [
    "type",
    "id",
    "parentId",
    "targetId",
    "appendParentId",
    "appendMode",
    "timestamp",
    "version",
    "cwd",
    "firstKeptEntryId",
    "reason",
    "tokensBefore",
    "thinkingLevel",
    "provider",
    "modelId",
    "fromId",
    "customType",
    "display",
    "label",
    "name",
    "excludeFromContext",
    "billsDisplaced",
  ]);
  const indexed = navigationValid && indexable && isIndexedSessionEntry(event);
  if (Object.hasOwn(event, "summary")) {
    entry.summary = !indexable ? null : typeof event.summary === "string" ? "" : event.summary;
  }
  if (Object.hasOwn(event, "content")) {
    entry.content = indexed ? [] : null;
  }
  if (isRecord(event.data)) {
    entry.data = pick(event.data, ["restart", "afterEntryId", "resultEntryIds"]);
  }
  if (isRecord(event.details)) {
    entry.details = pick(event.details, ["kind"]);
  }
  if (Object.hasOwn(event, "message")) {
    if (!isRecord(event.message)) {
      entry.message = null;
    } else {
      const message = pick(event.message, [
        "role",
        "provider",
        "model",
        "openclawModelPlacement",
        "excludeFromContext",
        "stopReason",
        "toolCallId",
        "toolUseId",
        "tool_call_id",
        "tool_use_id",
        "callId",
        "call_id",
        "toolName",
        "isError",
        "customType",
        "display",
        "command",
        "output",
      ]);
      // Only indexed messages enter reset pairing. Invalid messages still own
      // tree and last-completed semantics, but must never become indexed here.
      if (indexed && event.type === "message" && event.message.role === "assistant") {
        message.content = Array.isArray(event.message.content)
          ? extractToolCallsFromAssistant(event.message).map(({ id, name }) => ({
              type: "toolCall",
              id,
              name,
            }))
          : "";
      } else {
        message.content = indexed ? (Array.isArray(event.message.content) ? [] : "") : null;
      }
      if (typeof message.command === "string") {
        message.command = "";
      }
      if (typeof message.output === "string") {
        message.output = "";
      }
      message.details = {
        ...(isRecord(event.message.details) ? pick(event.message.details, ["kind"]) : {}),
        // Legacy ID inference can set isError later; retain the evidence now,
        // while keeping the original error flag for the pairing owner.
        openclawSyntheticMissingToolResult: isSyntheticMissingToolResult({
          ...event.message,
          isError: true,
        }),
      };
      entry.message = message;
    }
  }
  return entry;
}

/** The transaction owns this plan and all later point hydration. */
export function planSqliteParentForkSource(
  database: OpenClawAgentDatabase,
  sessionId: string,
  forkFrom?: "last-completed",
) {
  return readHotSessionTranscriptSnapshot(database, sessionId, "events", () => {
    const entries: TranscriptEvent[] = [];
    for (const row of iterateSqliteQuerySync(
      database.db,
      prepareTranscriptEventReadQuery(database, sessionId)
        .select([
          "seq",
          "navigation_valid",
          parentForkIndexableSql(database).as("entry_indexable"),
          transcriptEventModelNavigationSql(database.db).as("event_json"),
        ])
        .orderBy("seq", "asc"),
    )) {
      const event = compact(
        JSON.parse(row.event_json),
        row.navigation_valid !== 0,
        row.entry_indexable === null || row.entry_indexable !== 0,
      );
      if (event) {
        event[sourceSeq] = row.seq;
      }
      entries.push(event);
    }
    return resolveParentForkSourceTranscript(entries, forkFrom);
  });
}

/** Generated headers/controls pass through; source rows receive only effective ancestry edits. */
export function hydrateSqliteParentForkEvent(
  database: OpenClawAgentDatabase,
  sessionId: string,
  planned: TranscriptEvent,
): TranscriptEvent {
  if (!isRecord(planned)) {
    return planned;
  }
  const { [sourceSeq]: seq }: PlannedRecord = planned;
  if (seq === undefined) {
    return planned;
  }
  const row = readTranscriptEventAtSeqInTransaction(database, sessionId, seq);
  if (!row || !isRecord(row.event)) {
    throw new Error("Parent fork source row disappeared inside its transaction");
  }
  const event = { ...row.event };
  if (Object.hasOwn(planned, "parentId")) {
    event.parentId = planned.parentId;
  }
  if (Object.hasOwn(planned, "firstKeptEntryId")) {
    event.firstKeptEntryId = planned.firstKeptEntryId;
  }
  return event;
}
