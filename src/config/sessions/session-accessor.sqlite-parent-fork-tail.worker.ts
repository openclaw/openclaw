import {
  isPendingBackgroundResultMessage,
  readBackgroundResultPlacement,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { iterateSessionContextEntries } from "../../../packages/agent-core/src/harness/session/session.js";
import { executeSqliteQueryTakeFirstSync } from "../../infra/kysely-sync.js";
import type { OpenClawAgentReadOnlyDatabase } from "../../state/openclaw-agent-db-readonly-open.js";
import type { SessionParentForkDecision } from "./session-accessor.sqlite-contract.js";
import {
  estimateParentForkPromptTokens,
  isConfirmedForkCompaction,
  planParentForkDecision,
  readParentForkUsage,
  resolveParentForkLimitDecision,
} from "./session-accessor.sqlite-parent-fork.js";
import {
  hydrateSqliteParentForkEvent,
  planSqliteParentForkSource,
  readSqliteParentForkContextSource,
} from "./session-accessor.sqlite-parent-plan.js";
import { prepareTranscriptEventReadQuery } from "./session-accessor.sqlite-read.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import {
  readHotSessionTranscriptSnapshot,
  readSessionColdTranscript,
} from "./session-cold-storage-state.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import { findLastCompletedForkIndex } from "./session-parent-fork-completion.js";
import type { ParentForkTailOptions } from "./session-parent-fork.types.js";
import { readTranscriptPayload } from "./transcript-payload.js";
import type { SessionEntry } from "./types.js";

// Model replies record usage, so the newest one is normally a few rows from the end. This leaves
// room for a reply with many tool results and costs the same in a chat of any length.
const MAX_TAIL_ROWS = 256;
const MAX_TAIL_CHARS = 8 * 1024 * 1024;

/** Decides from the newest usable token count and the rows after it. Undefined: read the whole chat. */
export function needsParentForkIndex(
  database: OpenClawAgentReadOnlyDatabase,
  parentEntry: SessionEntry,
  options: ParentForkTailOptions = {},
): boolean {
  const cut = executeSqliteQueryTakeFirstSync(
    database.db,
    getSessionKysely(database.db)
      .selectFrom("transcript_event_identities")
      .select("seq")
      .where("session_id", "=", parentEntry.sessionId)
      .where("event_type", "in", ["compaction", "reset"])
      .limit(1),
  );
  return (
    cut !== undefined &&
    decideSqliteParentForkFromTail(database, parentEntry, options)?.status !== "skip"
  );
}

export function decideSqliteParentForkFromTail(
  database: OpenClawAgentReadOnlyDatabase,
  parentEntry: SessionEntry,
  { forkFrom, maxTokens, checkSelectedHistory }: ParentForkTailOptions = {},
): SessionParentForkDecision | undefined {
  if (readSessionColdTranscript(database.db, parentEntry.sessionId)) {
    return undefined; // Archived: the caller's read checks and restores it.
  }
  const tail: Parameters<typeof iterateSessionContextEntries>[0][number][] = [];
  let expectedId: string | null | undefined;
  let chars = 0;
  const rows = prepareTranscriptEventReadQuery(database, parentEntry.sessionId)
    .select(["seq", "event_json", "event_zstd", "event_utf8_bytes"])
    .orderBy("seq", "desc")
    .limit(1);
  let before = Number.MAX_SAFE_INTEGER;
  while (tail.length < MAX_TAIL_ROWS) {
    // One row per query: PostgreSQL loads a whole result before the first row can be checked.
    const row = executeSqliteQueryTakeFirstSync(database.db, rows.where("seq", "<", before));
    if (!row) {
      return undefined;
    }
    before = row.seq;
    const json = readTranscriptPayload(row);
    const event: unknown = JSON.parse(json);
    if (
      !isIndexedSessionEntry(event) ||
      (tail.length > 0 && event.id !== expectedId) ||
      Object.hasOwn(event, "appendMode") ||
      // Compactions, resets, leaves and moved results change which entries count.
      !["message", "custom_message", "custom", "model_change"].includes(event.type) ||
      readBackgroundResultPlacement(event) ||
      (event.type === "message" && isPendingBackgroundResultMessage(event.message))
    ) {
      return undefined;
    }
    chars += json.length;
    const usage = readParentForkUsage(event);
    if (usage === null || chars > MAX_TAIL_CHARS) {
      return undefined;
    }
    if (
      checkSelectedHistory &&
      !forkFrom &&
      tail.length === 0 &&
      isConfirmedForkCompaction(parentEntry, event)
    ) {
      const decision = planParentForkDecision(parentEntry, undefined, { maxTokens });
      if (decision.status === "skip") {
        return decision;
      }
      const { sessionId } = parentEntry;
      return readHotSessionTranscriptSnapshot(database, sessionId, "events", () => {
        const source =
          readSqliteParentForkContextSource(database, {
            agentId: database.agentId,
            path: database.path,
            sessionId,
          }) ?? planSqliteParentForkSource(database, sessionId);
        return source
          ? resolveParentForkLimitDecision(
              { parentEntry, maxTokens, enforceTokenLimit: true, contextOnly: true },
              source,
              (entry) => hydrateSqliteParentForkEvent(database, sessionId, entry),
            )
          : undefined;
      });
    }
    tail.unshift(event);
    expectedId = event.parentId;
    const end = forkFrom ? findLastCompletedForkIndex(tail) : tail.length - 1;
    if (usage && end >= 0) {
      const branchEntries = tail.slice(0, end + 1);
      // Entries hidden from the model count only in a chat without a compaction or reset, which
      // these rows cannot show. If they change the count, the full read has to decide.
      const [all, visible] = [
        branchEntries,
        Array.from(iterateSessionContextEntries(branchEntries), ({ entry }) => entry),
      ].map((entries) =>
        planParentForkDecision(
          parentEntry,
          estimateParentForkPromptTokens({ branchEntries: entries }),
          { maxTokens, preferTranscriptEstimate: forkFrom === "last-completed" },
        ),
      );
      return all?.parentTokens === visible?.parentTokens ? all : undefined;
    }
  }
  return undefined;
}
