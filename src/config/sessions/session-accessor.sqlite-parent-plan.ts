import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  extractToolCallsFromAssistant,
  isSyntheticMissingToolResult,
} from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { iterateSqliteQuerySync } from "../../infra/kysely-sync.js";
import { SqliteJsonlReadBudgetExceededError } from "../../infra/sqlite-jsonl-budget-error.js";
import type { OpenClawAgentReadOnlyDatabase } from "../../state/openclaw-agent-db-readonly-open.js";
import { createSessionTranscriptActiveContextReader } from "./session-accessor.sqlite-active-context-read.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { iterateForkLabels } from "./session-accessor.sqlite-parent-fork-read.js";
import {
  resolveParentForkContextSource,
  resolveParentForkSourceTranscript,
} from "./session-accessor.sqlite-parent-fork.js";
import { readCurrentProjectionSnapshot } from "./session-accessor.sqlite-projection-read.js";
import { prepareTranscriptEventReadQuery } from "./session-accessor.sqlite-read.js";
import type { ResolvedTranscriptReadScope } from "./session-accessor.sqlite-scope.js";
import { readTranscriptEventAtSeqInTransaction } from "./session-accessor.sqlite-transcript-metadata-read.js";
import { readHotSessionTranscriptSnapshot } from "./session-cold-storage-state.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import { transcriptEventJsonSql } from "./transcript-payload.js";
import { relinkSelectedTranscriptEntry } from "./transcript-tree.js";

const MAX_CONTEXT_FORK_BYTES = 16 * 1024 * 1024;
const MAX_THREAD_FORK_BYTES = 32 * 1024 * 1024;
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
    "sessionKey",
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
    entry.data = pick(event.data, ["restart", "afterEntryId", "resultEntryIds", "omissions"]);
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
  database: OpenClawAgentReadOnlyDatabase,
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

export function readSqliteParentForkContextSource(
  database: OpenClawAgentReadOnlyDatabase,
  scope: ResolvedTranscriptReadScope,
  options: {
    forkFrom?: "last-completed";
    threadFork?: boolean;
    skipLabels?: boolean;
    onOlderOmitted?: (omitted: { reason: string; bytes: number }) => void;
  } = {},
) {
  try {
    const positions = new Map<unknown, number>();
    const readContext = createSessionTranscriptActiveContextReader(
      {
        compaction: true,
        carryCustomEntries: true,
        threadFork: options.threadFork,
        onOlderOmitted: options.onOlderOmitted,
        forkFrom: options.forkFrom ?? "current",
        ignoreReadFence: true,
        maxMaterializedBytes: options.threadFork ? MAX_THREAD_FORK_BYTES : MAX_CONTEXT_FORK_BYTES,
        onEntry: (event, { rawSeq }) => void positions.set(asOptionalRecord(event)?.id, rawSeq),
      },
      true,
    );
    const snapshot = readCurrentProjectionSnapshot(database, scope, (projection) =>
      resolveParentForkContextSource(
        readContext(projection),
        options.threadFork && !options.skipLabels
          ? iterateForkLabels(projection, positions)
          : undefined,
      ),
    );
    return snapshot.kind === "value" ? snapshot.value : null;
  } catch (error) {
    if (error instanceof SqliteJsonlReadBudgetExceededError) {
      return null;
    }
    throw error;
  }
}

export function hydrateSqliteParentForkEvent(
  database: OpenClawAgentReadOnlyDatabase,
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
