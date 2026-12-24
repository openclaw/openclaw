import { randomUUID } from "node:crypto";
import { asOptionalRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import {
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { SqliteJsonlReadBudgetExceededError } from "../../infra/sqlite-jsonl-budget-error.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { scanSessionTranscriptNavigationTree } from "./session-accessor.sqlite-branch-summaries.js";
import { selectActiveCompactionMarkers } from "./session-accessor.sqlite-compaction-selection.js";
import { commitSqliteSessionDeletion } from "./session-accessor.sqlite-deletion.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { getActiveTranscriptKysely } from "./session-accessor.sqlite-projection-read.js";
import { getSessionKysely, type ResolvedSqliteScope } from "./session-accessor.sqlite-scope.js";
import {
  readNextTranscriptSeq,
  rotateTranscriptGenerationInTransaction,
} from "./session-accessor.sqlite-transcript-state.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import {
  isDegradedCompactionEvent,
  planInPlaceSessionMessageCut,
  summarizeSelectedCompactions,
  type SessionMessageCutReader,
} from "./session-message-cut-plan.js";
import { SESSION_MESSAGE_CUT_MAX_BYTES } from "./session-message-cut-read.js";
import type {
  SessionMessageCutIntent,
  SessionMessageCutResult,
} from "./session-message-cut.types.js";
import {
  applySessionTranscriptActivePathRepoint,
  prepareSessionTranscriptActivePathRepoint,
} from "./session-transcript-active-path-repoint.js";
import {
  reconcileSessionTranscriptIndexInTransaction,
  sessionTranscriptIndexNeedsReconcile,
} from "./session-transcript-index.js";
import { transcriptEventReadBytesSql } from "./session-transcript-read-bytes.js";
import { readTranscriptPayload, transcriptPredicateSql } from "./transcript-payload.js";
import {
  selectSessionTranscriptTreePathNodes,
  selectSessionTranscriptTreeTipNodes,
} from "./transcript-tree.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

type MessageCutProjection = {
  scheduleProjectionReconcile?: boolean;
  onProjectionReconcileNeeded?: () => void;
  sourceRepositoryWorkspaceId?: string;
};

export function createSessionMessageCutReader(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
): SessionMessageCutReader {
  reconcileSessionTranscriptIndexInTransaction(database.db, sessionId);
  const db = getActiveTranscriptKysely(database);
  let scanned:
    | {
        targetId: string | null;
        tree: ReturnType<typeof scanSessionTranscriptNavigationTree>["tree"];
      }
    | undefined;
  const resolve = (targetId: string | null) => {
    if (!scanned || scanned.targetId !== targetId) {
      const control = { type: "leaf", id: controlEventId(), parentId: tailEventId(), targetId };
      scanned = {
        targetId,
        tree: scanSessionTranscriptNavigationTree(database, sessionId, [control]).tree,
      };
    }
    return scanned.tree;
  };
  const readActivePredecessorId = (activePosition: number) =>
    activePosition <= 0
      ? null
      : (executeSqliteQueryTakeFirstSync(
          database.db,
          db
            .selectFrom("session_transcript_active_events as active")
            .innerJoin("transcript_event_identities as identity", (join) =>
              join
                .onRef("identity.session_id", "=", "active.session_id")
                .onRef("identity.seq", "=", "active.event_seq"),
            )
            .select("identity.event_id")
            .where("active.session_id", "=", sessionId)
            .where("active.active_position", "=", activePosition - 1),
        )?.event_id ?? null);
  const activeLeafEventId = () =>
    executeSqliteQueryTakeFirstSync(
      database.db,
      db
        .selectFrom("session_transcript_index_state")
        .select("leaf_event_id")
        .where("session_id", "=", sessionId),
    )?.leaf_event_id ?? null;
  const tailEventId = () =>
    executeSqliteQueryTakeFirstSync(
      database.db,
      db
        .selectFrom("transcript_event_identities")
        .select("event_id")
        .where("session_id", "=", sessionId)
        .orderBy("seq", "desc")
        .limit(1),
    )?.event_id ?? null;
  let controlId: string | undefined;
  const controlEventId = () => {
    for (; controlId === undefined;) {
      const candidate = randomUUID().slice(0, 8);
      if (readIdentity(candidate) === undefined) {
        controlId = candidate;
      }
    }
    return controlId;
  };
  const hasResetAfterSelection = (targetId: string | null) => {
    const targetSeq = targetId === null ? -1 : (readIdentity(targetId)?.seq ?? -1);
    return (
      executeSqliteQueryTakeFirstSync(
        database.db,
        db
          .selectFrom("transcript_event_identities")
          .select("event_id")
          .where("session_id", "=", sessionId)
          .where("event_type", "=", "reset")
          .where("seq", ">", targetSeq)
          .limit(1),
      ) !== undefined
    );
  };
  const readIdentity = (entryId: string) =>
    executeSqliteQueryTakeFirstSync(
      database.db,
      db
        .selectFrom("transcript_event_identities as identity")
        .leftJoin("session_transcript_active_events as active", (join) =>
          join
            .onRef("active.session_id", "=", "identity.session_id")
            .onRef("active.event_seq", "=", "identity.seq"),
        )
        .leftJoin("transcript_events as event", (join) =>
          join
            .onRef("event.session_id", "=", "identity.session_id")
            .onRef("event.seq", "=", "identity.seq"),
        )
        .select([
          "identity.event_type",
          "identity.parent_id",
          "identity.seq",
          "active.active_position",
        ])
        .select(transcriptPredicateSql(database.db, "message_role", "event").as("message_role"))
        .select(transcriptEventReadBytesSql("event").as("payload_bytes"))
        .where("identity.session_id", "=", sessionId)
        .where("identity.event_id", "=", entryId),
    );
  return {
    readTarget(entryId) {
      const row = readIdentity(entryId);
      if (!row) {
        return undefined;
      }
      return {
        eventType: row.event_type,
        messageRole: row.message_role,
        onActivePath: row.active_position !== null,
        repointTargetId:
          row.active_position === null ? null : readActivePredecessorId(row.active_position),
      };
    },
    readEditorMessage(entryId) {
      const row = readIdentity(entryId);
      if (!row) {
        return undefined;
      }
      if ((row.payload_bytes ?? 0) > SESSION_MESSAGE_CUT_MAX_BYTES) {
        throw new SqliteJsonlReadBudgetExceededError(
          `Session history editor content exceeds its ${SESSION_MESSAGE_CUT_MAX_BYTES}-byte read budget; export the transcript to inspect it without changing this session.`,
        );
      }
      const payload = executeSqliteQueryTakeFirstSync(
        database.db,
        db
          .selectFrom("transcript_events")
          .select(["event_json", "event_zstd", "event_utf8_bytes"])
          .where("session_id", "=", sessionId)
          .where("seq", "=", row.seq),
      );
      const event =
        payload && (payload.event_json !== null || payload.event_zstd !== null)
          ? asRecord(JSON.parse(readTranscriptPayload(payload)))
          : undefined;
      return asRecord(event?.message);
    },
    isBranchTip(entryId) {
      const tree = resolve(entryId);
      return (
        tree.leafId === entryId &&
        selectSessionTranscriptTreeTipNodes(tree, activeLeafEventId()).some(
          (tip) => tip.id === entryId,
        )
      );
    },
    selectedCompactions(targetId) {
      const isDegradedCompactionSeq = (seq: number): boolean => {
        const payload = executeSqliteQueryTakeFirstSync(
          database.db,
          db
            .selectFrom("transcript_events")
            .select(["event_json", "event_zstd", "event_utf8_bytes"])
            .where("session_id", "=", sessionId)
            .where("seq", "=", seq)
            .where(transcriptEventReadBytesSql(), "<=", SESSION_MESSAGE_CUT_MAX_BYTES),
        );
        if (!payload || (payload.event_json === null && payload.event_zstd === null)) {
          return false;
        }
        return isDegradedCompactionEvent(JSON.parse(readTranscriptPayload(payload)));
      };
      if (scanned?.targetId === targetId || hasResetAfterSelection(targetId)) {
        const tree = resolve(targetId);
        return tree.leafId === targetId
          ? summarizeSelectedCompactions(
              selectSessionTranscriptTreePathNodes(tree, targetId),
              ({ entry }) => entry?.type,
              ({ entry }) => typeof entry?.seq === "number" && isDegradedCompactionSeq(entry.seq),
            )
          : undefined;
      }
      if (targetId === null) {
        return { count: 0, degraded: false };
      }
      const position = readIdentity(targetId)?.active_position;
      if (position == null) {
        return undefined;
      }
      return summarizeSelectedCompactions(
        iterateSqliteQuerySync(
          database.db,
          selectActiveCompactionMarkers(database, sessionId).where(
            "active.active_position",
            "<=",
            position,
          ),
        ),
        (row) => row.type,
        (row) => isDegradedCompactionSeq(row.event_seq),
      );
    },
    canonicalBranchPathSeqs(leafEventId) {
      return selectSessionTranscriptTreePathNodes(resolve(leafEventId), leafEventId).flatMap(
        (node) => (typeof node.entry?.seq === "number" ? [node.entry.seq] : []),
      );
    },
    activeLeafEventId,
    tailEventId,
    allocateEventId: controlEventId,
  };
}

export function refuseInPlaceSessionMessageCutInDatabase(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  entry: SessionEntry,
  intent: SessionMessageCutIntent & { mode: "rewind" | "switch" },
  sourceRepositoryWorkspaceId?: string,
): Exclude<SessionMessageCutResult, { status: "created" }> | undefined {
  const plan = planInPlaceSessionMessageCut(
    entry,
    createSessionMessageCutReader(database, sessionId),
    intent,
    sourceRepositoryWorkspaceId,
  );
  return plan.status === "prepared" ? undefined : plan;
}

export function inPlaceSessionMessageCutPreflightNeedsWrite(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
): boolean {
  return sessionTranscriptIndexNeedsReconcile(database.db, sessionId);
}

export function installInPlaceSessionMessageCut(
  database: OpenClawAgentDatabase,
  resolved: ResolvedSqliteScope,
  params: SessionMessageCutIntent & { mode: "rewind" | "switch" },
  currentEntry: SessionEntry | undefined,
  projection?: MessageCutProjection,
): SessionMessageCutResult {
  if (!currentEntry?.sessionId) {
    return { status: "missing-session" };
  }
  const sessionId = currentEntry.sessionId;
  const reader = createSessionMessageCutReader(database, sessionId);
  const plan = planInPlaceSessionMessageCut(
    currentEntry,
    reader,
    params,
    projection?.sourceRepositoryWorkspaceId,
  );
  if (plan.status !== "prepared") {
    return plan;
  }
  commitSqliteSessionDeletion(params.sourceKey, currentEntry);
  rotateTranscriptGenerationInTransaction(database, sessionId);
  const repoint = prepareSessionTranscriptActivePathRepoint(
    database.db,
    sessionId,
    plan.leafTargetId,
    (leafEventId) => reader.canonicalBranchPathSeqs?.(leafEventId),
  );
  const appended = appendTranscriptEventsInTransaction(
    database,
    {
      ...resolved,
      sessionId,
      sessionKey: readTranscriptOwnerSessionKey(database, sessionId) ?? params.targetKey,
    },
    [plan.leafEvent],
    projection,
  );
  if (repoint && appended > 0) {
    applySessionTranscriptActivePathRepoint(
      database.db,
      sessionId,
      repoint,
      readNextTranscriptSeq(database, sessionId) - 1,
    );
  } else {
    projection?.onProjectionReconcileNeeded?.();
  }
  writeSessionEntry(database, params.targetKey, plan.result.entry);
  return plan.result;
}

function readTranscriptOwnerSessionKey(
  database: OpenClawAgentDatabase,
  sessionId: string,
): string | undefined {
  return executeSqliteQueryTakeFirstSync(
    database.db,
    getSessionKysely(database.db)
      .selectFrom("session_windows")
      .select("session_key")
      .where("session_id", "=", sessionId),
  )?.session_key;
}
