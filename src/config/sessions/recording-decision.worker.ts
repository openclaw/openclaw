import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import {
  ensureSessionInputCompletionsSchema,
  hasSessionPendingInputsSchema,
  SESSION_INPUT_COMPLETIONS_TABLE,
} from "../../state/openclaw-agent-pending-inputs-schema.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { parseRecordingKey, recordingPosition, type RecordingScope } from "./recording-attempt.js";
import { readSessionEntryIdentity } from "./session-accessor.sqlite-entry-read.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import { hasArchivedRecordingInput } from "./session-cold-storage-payload-read.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";

type OpenClawAgentDatabaseReader = Pick<OpenClawAgentDatabase, "agentId" | "db" | "path">;
const RECORDING_REFUSED = JSON.stringify({ kind: "recording-refused" });
export type RecordingDecision =
  | "accepted"
  | "queued"
  | "cancelled"
  | "interrupted"
  | "not-sent"
  | "local-only"
  | "fresh";

export function decideRecording(
  database: OpenClawAgentDatabaseReader,
  scope: RecordingScope,
  key: string,
  close: boolean | "retained",
): RecordingDecision {
  const binding = parseRecordingKey(key);
  if (!binding) {
    return "local-only";
  }
  const { sessionKey, sessionId } = scope;
  const connection = database.db;
  const db = getSessionKysely(connection);
  const owner = executeSqliteQueryTakeFirstSync(
    connection,
    db
      .selectFrom("session_windows as w")
      .innerJoin("session_nodes as n", "n.session_key", "w.session_key")
      .leftJoin("transcript_rewrite_watermarks as g", "g.session_id", "w.session_id")
      .leftJoin("session_transcript_index_state as i", "i.session_id", "w.session_id")
      .select([
        "n.current_session_id",
        "g.generation",
        "i.indexed_seq",
        "i.leaf_event_id",
        "i.needs_rebuild",
      ])
      .select((eb) =>
        eb
          .exists(
            eb
              .selectFrom("session_transcript_cold_archives")
              .select("session_id")
              .where("session_id", "=", sessionId),
          )
          .as("cold"),
      )
      .where("w.session_id", "=", sessionId)
      .where("w.session_key", "=", sessionKey),
  );
  if (!owner) {
    return "local-only";
  }
  const transcript = getTranscriptKysely<DB>(connection);
  const committed = executeSqliteQueryTakeFirstSync(
    connection,
    transcript
      .selectFrom("transcript_event_identities")
      .select("seq")
      .where("session_id", "=", sessionId)
      .where("message_idempotency_key", "=", key),
  );
  if (committed) {
    return "accepted";
  }
  if (owner.cold && close !== false && hasArchivedRecordingInput(database, sessionId, key)) {
    return "accepted";
  }
  const pending =
    hasSessionPendingInputsSchema(connection) &&
    executeSqliteQueryTakeFirstSync(
      connection,
      db
        .selectFrom("session_pending_inputs")
        .select(["state", "consumed_event_id"])
        .where("session_id", "=", sessionId)
        .where("session_key", "=", sessionKey)
        .where("idempotency_key", "=", key),
    );
  if (pending) {
    if (pending.consumed_event_id !== null) {
      return "accepted";
    }
    if (
      pending.state === "queued" ||
      pending.state === "cancelled" ||
      pending.state === "interrupted"
    ) {
      return pending.state;
    }
    return "local-only";
  }
  const completion = (id: string) =>
    tableExists(connection, SESSION_INPUT_COMPLETIONS_TABLE)
      ? executeSqliteQueryTakeFirstSync(
          connection,
          db
            .selectFrom("session_input_completions")
            .select(["outcome_json", "session_key", "run_id"])
            .where("session_id", "=", sessionId)
            .where("idempotency_key", "=", id),
        )
      : undefined;
  const refused = (id: string, row: ReturnType<typeof completion>) =>
    row?.outcome_json === RECORDING_REFUSED &&
    row.session_key === sessionKey &&
    row.run_id + ":user" === id;
  const previous = completion(key);
  const entry = readSessionEntryIdentity(database, sessionKey);
  if (
    entry?.sessionId !== sessionId ||
    owner.cold ||
    owner.needs_rebuild ||
    owner.generation !== binding.generation ||
    owner.current_session_id !== sessionId ||
    (owner.indexed_seq ?? -1) !== binding.seq ||
    recordingPosition(scope, owner.leaf_event_id, entry.lifecycleRevision ?? null) !==
      binding.position ||
    (binding.previous && !refused(binding.previous, completion(binding.previous)))
  ) {
    return "local-only";
  }
  if (previous) {
    return refused(key, previous) ? "not-sent" : "local-only";
  }
  if (close !== true) {
    return "fresh";
  }
  ensureSessionInputCompletionsSchema(connection);
  executeSqliteQuerySync(
    connection,
    db.insertInto("session_input_completions").values({
      session_id: sessionId,
      session_key: sessionKey,
      idempotency_key: key,
      run_id: key.slice(0, -5),
      request_hash: key,
      outcome_json: RECORDING_REFUSED,
      succeeded: 0,
      completed_at: Date.now(),
    }),
  );
  return "not-sent";
}

export function assertFreshRecording(
  database: OpenClawAgentDatabaseReader,
  scope: RecordingScope,
  key: string,
) {
  if (decideRecording(database, scope, key, false) !== "fresh") {
    throw new Error("Recording admission is closed. Check delivery before continuing.");
  }
}
