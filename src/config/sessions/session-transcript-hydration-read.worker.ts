import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { WorkerTaskControl } from "@openclaw/worker-runtime/worker";
import type { WorkerTaskChannel } from "../../infra/worker-task-server.js";
import type { SessionTranscriptActiveContextReadOptions } from "./session-accessor.sqlite-active-context-read.js";
import type { SessionCompactionPreparation } from "./session-history-read.types.js";
import type {
  SessionTranscriptHydrationWorkerRequest,
  SessionTranscriptHydrationWorkerInput,
  SessionTranscriptHydrationWorkerResult,
} from "./session-transcript-hydration.types.js";
import type { SessionTranscriptHydrationConsumer } from "./session-transcript-hydration.worker.js";
import {
  MAX_SESSION_ROW_FACTS_KEYS,
  type SessionTranscriptWorkerValues,
} from "./session-transcript-worker.types.js";

export async function readSessionTranscriptHydrationRequest(
  request: SessionTranscriptHydrationWorkerRequest,
  channel: WorkerTaskChannel | undefined,
  control: WorkerTaskControl,
): Promise<SessionTranscriptWorkerValues[SessionTranscriptHydrationWorkerRequest["kind"]]> {
  if (request.kind === "transcript-maintenance") {
    const { withOpenClawAgentDatabaseReadOnly } =
      await import("../../state/openclaw-agent-db-readonly.js");
    const { readSessionTranscriptMaintenance } =
      await import("./session-transcript-maintenance-read.js");
    const { executeSqliteQueryTakeFirstSync } = await import("../../infra/kysely-sync.js");
    const { getSessionKysely } = await import("./session-accessor.sqlite-scope.js");
    const result = withOpenClawAgentDatabaseReadOnly(
      (database) => {
        const facts = readSessionTranscriptMaintenance(database, request.target, request.request);
        if (request.request.operation !== "version") {
          return facts;
        }
        // Read after the version, so an edit between the two reads is seen as newer.
        const rewrite = executeSqliteQueryTakeFirstSync(
          database.db,
          getSessionKysely(database.db)
            .selectFrom("transcript_rewrite_watermarks")
            .select("updated_at")
            .where("session_id", "=", request.target.sessionId),
        );
        return { ...facts, rewrittenAt: rewrite?.updated_at };
      },
      { ...request.database, env: request.target.env },
    );
    if (!result.found) {
      throw new Error("Session transcript is unavailable for maintenance planning");
    }
    return result.value;
  }
  if (request.kind === "latest-active-message") {
    const { readLatestSessionTranscriptMessageEvent } =
      await import("./session-accessor.sqlite-active-events.js");
    return {
      kind: "latest-active-message",
      message: readLatestSessionTranscriptMessageEvent(request.target, {
        readOnly: true,
        resolvedScope: request.resolvedScope,
      }),
    };
  }
  if (request.kind === "recent-active-events") {
    const { readRecentSessionTranscriptActiveEvents } =
      await import("./session-accessor.sqlite-active-events.js");
    return {
      kind: "recent-active-events",
      events: readRecentSessionTranscriptActiveEvents(request.target, request.maxEvents, {
        readOnly: true,
        resolvedScope: request.resolvedScope,
      }),
    };
  }
  if (request.kind === "current-turn-entry") {
    const { readSessionTranscriptCurrentTurnEntry } =
      await import("./session-accessor.sqlite-current-turn.js");
    return readSessionTranscriptCurrentTurnEntry(request.target, {
      entryId: request.entryId,
      version: request.version,
      includeEntry: request.includeEntry,
      allowLaterAppends: request.allowLaterAppends,
      readOnly: true,
      resolvedScope: request.resolvedScope,
    });
  }
  const consume: SessionTranscriptHydrationConsumer | undefined = channel
    ? async (chunk, transfers) => {
        const response = await channel.request(chunk, transfers);
        response.consumed();
      }
    : undefined;
  return readTranscriptHydration(request, consume, control);
}

async function readTranscriptHydration(
  request: SessionTranscriptHydrationWorkerInput,
  consume: SessionTranscriptHydrationConsumer | undefined,
  control: WorkerTaskControl,
): Promise<SessionTranscriptHydrationWorkerResult> {
  const { readSessionTranscriptCompactionPlanInTransaction } =
    await import("./session-accessor.sqlite-active-context-read.js");
  const { readSessionCompactionPreparation, streamSessionTranscriptHydration } =
    await import("./session-transcript-hydration.worker.js");
  if (request.limits) {
    const selection = request.transcript;
    if (
      selection &&
      (selection.sessionKey !== request.resolvedScope.sessionKey ||
        selection.entryIds.length > MAX_SESSION_ROW_FACTS_KEYS)
    ) {
      throw new Error("Transcript hydration cohort must select its own bounded session");
    }
    const { readSessionTranscriptAnchorFactsInDatabase } =
      await import("./session-transcript-anchor-read.kernel.js");
    const { assertOpenClawAgentDatabaseIdentity } =
      await import("../../state/openclaw-agent-db-identity.js");
    let transcript: Extract<
      SessionTranscriptWorkerValues["transcript-hydration"],
      { kind: "bounded" }
    >["transcript"];
    let residentRows: Array<{ rawSeq: number; serializedBytes: number }> | undefined;
    let compaction: SessionCompactionPreparation | undefined;
    let sequences: number[] = [];
    const options: SessionTranscriptActiveContextReadOptions = {
      ...request.limits,
      onRead: (projection, rows, messagePresence) => {
        sequences = rows.map((row) => row.rawSeq);
        if (!projection.hasUnindexedPrefix) {
          residentRows = rows;
        }
        const { database, resolved } = projection;
        if (request.expectedIdentity) {
          assertOpenClawAgentDatabaseIdentity(database, request.expectedIdentity);
        }
        if (request.compaction) {
          compaction = readSessionCompactionPreparation(database, request);
        }
        if (selection) {
          transcript = readSessionTranscriptAnchorFactsInDatabase(
            database,
            { ...resolved, sessionKey: selection.sessionKey },
            selection,
            undefined,
            projection,
            request.preparedEntry,
            messagePresence,
          );
        }
      },
    };
    const facts = () => ({
      residentRows,
      ...(selection ? { transcript } : {}),
      ...(compaction ? { compaction } : {}),
    });
    if ("compaction" in request.limits && request.limits.compaction) {
      if (!consume) {
        throw new Error("Compaction transcript hydration requires its host channel");
      }
      return streamSessionTranscriptHydration(request, consume, control, (database) => {
        const snapshot = readSessionTranscriptCompactionPlanInTransaction(
          database,
          request.resolvedScope,
          options,
        );
        return { snapshot, sequences, ...facts() };
      });
    }
    const { readSessionTranscriptBoundedActiveContextCore } =
      await import("./session-accessor.sqlite-active-context.js");
    const snapshot = readSessionTranscriptBoundedActiveContextCore(request.target, {
      ...options,
      readOnly: true,
      resolvedScope: request.resolvedScope,
    });
    return { kind: "bounded" as const, snapshot, ...facts() };
  }
  if (!consume) {
    throw new Error("Full transcript hydration requires its host channel");
  }
  const messageIdempotencyKey = request.messageIdempotencyKey;
  if (messageIdempotencyKey !== undefined) {
    const { readIdempotencyKeyOwner, readTranscriptMessageByScopedIdempotencyKey } =
      await import("./session-accessor.sqlite-transcript-identity.js");
    const {
      findAssistantTranscriptEventInDatabase,
      readTranscriptEventId,
      readTranscriptIdentityByEventId,
    } = await import("./session-accessor.sqlite-read.js");
    return streamSessionTranscriptHydration(request, consume, control, (database) => {
      const sessionId = request.resolvedScope.sessionId;
      const owner = readIdempotencyKeyOwner(database, sessionId, messageIdempotencyKey);
      const indexed = owner
        ? readTranscriptMessageByScopedIdempotencyKey(
            database,
            {
              ...request.resolvedScope,
              sessionKey: request.resolvedScope.sessionKey ?? request.target.sessionKey ?? "",
            },
            messageIdempotencyKey,
            "scan",
          )
        : undefined;
      const indexedMessage = indexed?.message;
      if (
        owner &&
        isRecord(indexedMessage) &&
        indexedMessage.role === "assistant" &&
        indexedMessage.idempotencyKey === messageIdempotencyKey
      ) {
        const later = findAssistantTranscriptEventInDatabase(
          database,
          sessionId,
          messageIdempotencyKey,
          owner.seq,
        );
        const laterEventId = later ? readTranscriptEventId(later.event) : undefined;
        const laterIdentity =
          laterEventId === undefined
            ? undefined
            : readTranscriptIdentityByEventId(database, sessionId, laterEventId);
        return { sequences: [laterIdentity?.seq ?? owner.seq] };
      }
      const match = findAssistantTranscriptEventInDatabase(
        database,
        sessionId,
        messageIdempotencyKey,
      );
      const eventId = match ? readTranscriptEventId(match.event) : undefined;
      const identity =
        eventId === undefined
          ? undefined
          : readTranscriptIdentityByEventId(database, sessionId, eventId);
      return { sequences: identity ? [identity.seq] : [] };
    });
  }
  return streamSessionTranscriptHydration(request, consume, control);
}
