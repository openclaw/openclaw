import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { MAX_PAYLOAD_BYTES } from "../../gateway/payload-limits.js";
import { jsonNativeFieldsValid } from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import {
  hasSessionPendingInputsSchema,
  SESSION_INPUT_COMPLETIONS_TABLE,
} from "../../state/openclaw-agent-pending-inputs-schema.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { readExactSessionEntryRow } from "./session-accessor.sqlite-entry-read.js";
import { readSessionInputCompletion } from "./session-accessor.sqlite-pending-inputs.js";
import { readTranscriptEventMessage } from "./session-accessor.sqlite-read.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import { readTranscriptMessageByScopedIdempotencyKey } from "./session-accessor.sqlite-transcript-identity.js";
import { isSameSessionOccurrence } from "./session-archive-undo.js";
import { projectTranscriptPayloadNavigationSql } from "./session-model-context-projection.js";
import type { PendingInputSourceSnapshot } from "./session-pending-input-operations.types.js";
import type { Input as PendingInputSourceRequest } from "./session-pending-input-source.types.js";
import { parseSessionPendingInputMessage } from "./session-pending-input-value.js";
import { sessionTranscriptIndexNeedsReconcile } from "./session-transcript-index.js";
import { SessionTranscriptProjectionUnavailableError } from "./session-transcript-projection-error.js";
import { transcriptEventReadBytesSql } from "./session-transcript-read-bytes.js";
import { matchesPersistedClientRunId } from "./terminal-status.js";
import { readMessageIdempotencyKey } from "./transcript-message-identity.js";
import { transcriptEventNavigationSql, transcriptPredicateSql } from "./transcript-payload.js";

export function readPendingInputSourceInDatabase(
  database: Pick<OpenClawAgentDatabase, "agentId" | "path" | "db">,
  input: PendingInputSourceRequest["input"],
): PendingInputSourceSnapshot {
  const query = getSessionKysely(database.db);
  const readPending = !input.registeredRun && hasSessionPendingInputsSchema(database.db);
  const source = executeSqliteQueryTakeFirstSync(
    database.db,
    query
      .selectFrom("session_nodes")
      .innerJoin(
        "session_windows",
        "session_windows.session_id",
        "session_nodes.current_session_id",
      )
      .select("current_session_id")
      .select((eb) => [
        (readPending
          ? eb
              .selectFrom("session_pending_inputs")
              .select((pending) => pending.fn<number>("octet_length", ["message_json"]).as("bytes"))
              .where("session_key", "=", input.sessionKey)
              .where("session_id", "=", input.sessionId)
              .where("idempotency_key", "=", input.idempotencyKey)
          : eb.val(null)
        ).as("pending_bytes"),
        (input.pendingOnly
          ? eb.val(null)
          : eb
              .selectFrom("transcript_event_identities as identity")
              .innerJoin("transcript_events as event", (join) =>
                join
                  .onRef("event.session_id", "=", "identity.session_id")
                  .onRef("event.seq", "=", "identity.seq"),
              )
              .select(transcriptEventReadBytesSql("event").as("bytes"))
              .where("identity.session_id", "=", input.sessionId)
              .where("identity.message_idempotency_key", "=", input.idempotencyKey)
              .orderBy("identity.seq", "desc")
              .limit(1)
        ).as("committed_bytes"),
      ])
      .where("session_nodes.session_key", "=", input.sessionKey)
      .where("session_windows.session_key", "=", input.sessionKey),
  );
  if (
    source?.current_session_id !== input.sessionId ||
    (source.pending_bytes === null && source.committed_bytes === null)
  ) {
    return { kind: "source", current: source?.current_session_id === input.sessionId };
  }
  return runSqliteReadSnapshotSync(database.db, () => {
    const db = getSessionKysely(database.db);
    const snapshot: PendingInputSourceSnapshot = { kind: "source", current: false };
    if (input.registeredRun) {
      const entry = readExactSessionEntryRow(
        database,
        input.sessionKey,
        "list",
        "canonical",
      )?.entry;
      snapshot.current =
        entry !== undefined &&
        isSameSessionOccurrence(entry, {
          sessionId: input.sessionId,
          lifecycleRevision: input.registeredRun.lifecycleRevision,
        });
    } else {
      const session = executeSqliteQueryTakeFirstSync(
        database.db,
        db
          .selectFrom("session_nodes")
          .innerJoin(
            "session_windows",
            "session_windows.session_id",
            "session_nodes.current_session_id",
          )
          .select("current_session_id")
          .where("session_nodes.session_key", "=", input.sessionKey)
          .where("session_windows.session_key", "=", input.sessionKey),
      );
      snapshot.current = session?.current_session_id === input.sessionId;
    }
    if (!snapshot.current) {
      return snapshot;
    }
    const pendingQuery = db
      .selectFrom("session_pending_inputs")
      .where("session_pending_inputs.session_key", "=", input.sessionKey)
      .where("session_pending_inputs.session_id", "=", input.sessionId)
      .where("session_pending_inputs.idempotency_key", "=", input.idempotencyKey);
    const pending = readPending
      ? executeSqliteQueryTakeFirstSync(
          database.db,
          pendingQuery.select((eb) => eb.fn<number>("octet_length", ["message_json"]).as("bytes")),
        )
      : undefined;
    if (pending) {
      if (pending.bytes > MAX_PAYLOAD_BYTES) {
        throw new Error("Submitted input exceeds the Gateway payload limit");
      }
      const retained = executeSqliteQueryTakeFirstSync(
        database.db,
        pendingQuery
          .leftJoin("transcript_event_identities as consumed", (join) =>
            join
              .onRef("consumed.session_id", "=", "session_pending_inputs.session_id")
              .onRef("consumed.event_id", "=", "session_pending_inputs.consumed_event_id"),
          )
          .leftJoin("session_transcript_active_events as active", (join) =>
            join
              .onRef("active.session_id", "=", "consumed.session_id")
              .onRef("active.event_seq", "=", "consumed.seq"),
          )
          .selectAll("session_pending_inputs")
          .select("active.message_position"),
      );
      if (retained) {
        const { message_position, ...row } = retained;
        snapshot.pending = row;
        if (
          message_position !== null &&
          !sessionTranscriptIndexNeedsReconcile(database.db, input.sessionId)
        ) {
          snapshot.committedMessageSeq = message_position + 1;
        }
      }
    } else if (!input.pendingOnly) {
      let identities = db
        .selectFrom("transcript_event_identities as identity")
        .innerJoin("transcript_events as event", (join) =>
          join
            .onRef("event.session_id", "=", "identity.session_id")
            .onRef("event.seq", "=", "identity.seq"),
        )
        .leftJoin("session_transcript_active_events as active", (join) =>
          join
            .onRef("active.session_id", "=", "identity.session_id")
            .onRef("active.event_seq", "=", "identity.seq"),
        )
        .where("identity.session_id", "=", input.sessionId);
      const registered = input.registeredRun;
      if (registered) {
        identities = identities
          .where("identity.created_at", ">=", registered.createdAt)
          .where("identity.created_at", "<=", registered.endedAt)
          .where(transcriptPredicateSql(database.db, "message_role", "event"), "=", "user")
          .where("active.message_position", "is not", null);
        const navigation = transcriptEventNavigationSql(database.db, "event");
        for (const { key, inputJson } of iterateSqliteQuerySync(
          database.db,
          identities
            .select("identity.message_idempotency_key as key")
            .select((eb) =>
              eb
                .case()
                .when(jsonNativeFieldsValid(database.db, navigation))
                .then(projectTranscriptPayloadNavigationSql(database.db, navigation))
                .else(navigation)
                .end()
                .as("inputJson"),
            )
            .where("identity.message_idempotency_key", ">=", registered.runId)
            .where("identity.message_idempotency_key", "<", registered.runId + "\uffff")
            .where("identity.message_idempotency_key", "!=", input.idempotencyKey),
        )) {
          if (
            !key?.endsWith(":user") ||
            !matchesPersistedClientRunId(registered.runId, key.slice(0, -":user".length))
          ) {
            continue;
          }
          const message = readTranscriptEventMessage(JSON.parse(inputJson));
          if (asOptionalRecord(message?.["__openclaw"])?.steerTargetRunId == null) {
            return snapshot;
          }
        }
      }
      const transcript = executeSqliteQueryTakeFirstSync(
        database.db,
        identities
          .select(transcriptEventReadBytesSql("event").as("bytes"))
          .select("active.message_position")
          .$if(input.requesterSettleOnly === true, (selection) =>
            selection.select((eb) =>
              eb
                .case()
                .when(
                  eb.and([eb("event.event_json", "is", null), eb("event.event_zstd", "is", null)]),
                )
                .then(transcriptEventNavigationSql(database.db, "event"))
                .else(null)
                .end()
                .as("cold_navigation"),
            ),
          )
          .where("identity.message_idempotency_key", "=", input.idempotencyKey)
          .orderBy("identity.seq", "desc")
          .limit(1),
      );
      if (transcript && transcript.bytes > MAX_PAYLOAD_BYTES) {
        throw new Error("Submitted input exceeds the Gateway payload limit");
      }
      if (transcript) {
        if (sessionTranscriptIndexNeedsReconcile(database.db, input.sessionId)) {
          throw new SessionTranscriptProjectionUnavailableError(input.sessionId);
        }
        if (transcript.cold_navigation) {
          const message = readTranscriptEventMessage(JSON.parse(transcript.cold_navigation));
          if (
            message?.role === "user" &&
            readMessageIdempotencyKey(message) === input.idempotencyKey &&
            asOptionalRecord(message.provenance)?.sourceTool === "subagent_settle"
          ) {
            // Only return positive evidence. A partial match still requires the original payload.
            return { ...snapshot, committedRequesterSettle: true };
          }
        }
        const committed = readTranscriptMessageByScopedIdempotencyKey(
          database,
          { ...input, agentId: database.agentId, path: database.path },
          input.idempotencyKey,
          "scan",
        );
        snapshot.committed = committed
          ? parseSessionPendingInputMessage(JSON.stringify(committed.message))
          : undefined;
        if (snapshot.committed && transcript.message_position !== null) {
          snapshot.committedMessageSeq = transcript.message_position + 1;
        }
      }
    }
    if (input.includeCompletion && tableExists(database.db, SESSION_INPUT_COMPLETIONS_TABLE)) {
      snapshot.completion = readSessionInputCompletion(database, input)?.outcome;
    }
    return snapshot;
  });
}
