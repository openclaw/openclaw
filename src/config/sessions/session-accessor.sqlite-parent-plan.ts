import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  extractToolCallsFromAssistant,
  isSyntheticMissingToolResult,
} from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { iterateSqliteQuerySync } from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import type {
  ForkSessionFromParentTranscriptParams,
  SessionParentForkDecision,
  TranscriptEvent,
} from "./session-accessor.sqlite-contract.js";
import {
  buildForkedChildTranscriptEvents,
  resolveParentForkLimitDecision,
  resolveParentForkSourceTranscript,
} from "./session-accessor.sqlite-parent-fork.js";
import { prepareTranscriptEventReadQuery } from "./session-accessor.sqlite-read.js";
import { readTranscriptEventAtSeqInTransaction } from "./session-accessor.sqlite-transcript-metadata-read.js";
import { readTranscriptGenerationInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { readHotSessionTranscriptSnapshot } from "./session-cold-storage-state.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import type {
  ParentForkInheritedRow,
  ParentForkInheritedTranscript,
} from "./session-parent-fork-copy.types.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import { transcriptEventJsonSql } from "./transcript-payload.js";
import { relinkSelectedTranscriptEntry } from "./transcript-tree.js";

const sourceSeq = Symbol("parent-fork-source-seq");
type PlannedRecord = Record<string, unknown> & { [sourceSeq]?: number };

function pick(record: Record<string, unknown>, keys: readonly string[]) {
  return Object.fromEntries(
    keys.filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]]),
  );
}

function compact(event: TranscriptEvent): PlannedRecord | null {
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
  const indexed = isIndexedSessionEntry(event);
  if (Object.hasOwn(event, "summary")) {
    entry.summary = typeof event.summary === "string" ? "" : event.summary;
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

export function planSqliteParentForkSource(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  forkFrom?: "last-completed",
) {
  return readHotSessionTranscriptSnapshot(database, sessionId, "events", () => {
    const entries: TranscriptEvent[] = [];
    for (const row of iterateSqliteQuerySync(
      database.db,
      prepareTranscriptEventReadQuery(database, sessionId)
        .select(["seq", transcriptEventJsonSql(database.db).as("event_json")])
        .orderBy("seq", "asc"),
    )) {
      const event = compact(JSON.parse(row.event_json));
      if (event) {
        event[sourceSeq] = row.seq;
      }
      entries.push(event);
    }
    return resolveParentForkSourceTranscript(entries, forkFrom);
  });
}

export function hydrateSqliteParentForkEvent(
  database: Pick<OpenClawAgentDatabase, "db">,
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
  const { parentId } = planned;
  const event = {
    ...(parentId === null || typeof parentId === "string"
      ? relinkSelectedTranscriptEntry(row.event, parentId)
      : row.event),
  };
  if (Object.hasOwn(planned, "firstKeptEntryId")) {
    event.firstKeptEntryId = planned.firstKeptEntryId;
  }
  return event;
}

export type SqliteParentForkCopyPlanInput = {
  sessionId: string;
  parentSessionFile: string;
  targetSessionId: string;
  limit: Pick<
    ForkSessionFromParentTranscriptParams,
    "enforceTokenLimit" | "forkFrom" | "maxTokens" | "parentEntry"
  >;
};

export type SqliteParentForkCopyPlan =
  | { status: "unsupported" }
  | { status: "failed" }
  | { status: "too-large"; decision: Extract<SessionParentForkDecision, { status: "skip" }> }
  | {
      status: "prepared";
      events: TranscriptEvent[];
      inheritedTranscript?: ParentForkInheritedTranscript;
    };

function toInheritedRow(entry: TranscriptEvent): ParentForkInheritedRow {
  if (!isRecord(entry)) {
    return { event: entry };
  }
  const { [sourceSeq]: seq }: PlannedRecord = entry;
  if (seq === undefined) {
    return { event: entry };
  }
  return {
    seq,
    ...(typeof entry.id === "string" ? { id: entry.id } : {}),
    ...(Object.hasOwn(entry, "parentId") ? { parentId: entry.parentId } : {}),
    ...(Object.hasOwn(entry, "firstKeptEntryId")
      ? { firstKeptEntryId: entry.firstKeptEntryId }
      : {}),
  };
}

export function planSqliteParentForkCopy(
  database: Pick<OpenClawAgentDatabase, "db">,
  input: SqliteParentForkCopyPlanInput,
): SqliteParentForkCopyPlan {
  if (isPostgresSqlConnection(database.db)) {
    return { status: "unsupported" };
  }
  try {
    return runSqliteReadSnapshotSync(database.db, (): SqliteParentForkCopyPlan => {
      const source = planSqliteParentForkSource(database, input.sessionId, input.limit.forkFrom);
      if (!source) {
        return { status: "failed" };
      }
      const decision = resolveParentForkLimitDecision(input.limit, source, (event) =>
        hydrateSqliteParentForkEvent(database, input.sessionId, event),
      );
      if (decision) {
        return { status: "too-large", decision };
      }
      const events = buildForkedChildTranscriptEvents({
        parentSessionFile: input.parentSessionFile,
        source,
        targetSessionId: input.targetSessionId,
      });
      const inherited = source.branchEntries;
      if (
        inherited.length === 0 ||
        !inherited.every((entry, index) => events[index + 1] === entry)
      ) {
        return {
          status: "prepared",
          events: events.map((event) =>
            hydrateSqliteParentForkEvent(database, input.sessionId, event),
          ),
        };
      }
      return {
        status: "prepared",
        events: [events[0], ...events.slice(inherited.length + 1)],
        inheritedTranscript: {
          sourceSessionId: input.sessionId,
          generation: readTranscriptGenerationInTransaction(database, input.sessionId) ?? null,
          rows: inherited.map(toInheritedRow),
        },
      };
    });
  } catch (error) {
    if (error instanceof SessionTranscriptColdError) {
      return { status: "unsupported" };
    }
    throw error;
  }
}
