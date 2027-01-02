import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sql } from "kysely";
import { jsonNativeFieldsValid, jsonPathValue } from "../../infra/database-engine/json-values.js";
import { iterateSqliteQuerySync } from "../../infra/kysely-sync.js";
import { normalizeInputProvenance } from "../../sessions/input-provenance.js";
import { readReplyRecipient, type ReplyRecipient } from "../../sessions/reply-recipient.js";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import { buildRunUserTurnIdempotencyKey } from "../../sessions/user-turn-transcript.metadata.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { getSessionKysely, type ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import {
  readIdempotencyKeyOwner,
  readTranscriptMessageByEventId,
} from "./session-accessor.sqlite-transcript-identity.js";
import { transcriptEventJsonSql, transcriptEventNavigationSql } from "./transcript-payload.js";

const sourceSessionKey = (message: unknown) =>
  normalizeInputProvenance(asOptionalRecord(message)?.provenance)?.sourceSessionKey;

export function readRunReplyRecipientInTransaction(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
  message: unknown,
): ReplyRecipient | undefined {
  const record = asOptionalRecord(message);
  const runId = readSessionTranscriptRunId(message);
  if (record?.role !== "assistant" || record.stopReason === "toolUse" || !runId) {
    return undefined;
  }
  const owner = readIdempotencyKeyOwner(
    database,
    scope.sessionId,
    buildRunUserTurnIdempotencyKey(runId),
  );
  const request = owner && readTranscriptMessageByEventId(database, scope, owner.eventId)?.message;
  const recipient = readReplyRecipient(request);
  if (!owner || !recipient) {
    return undefined;
  }
  const navigation = transcriptEventNavigationSql(database.db, "transcript_events");
  const native = jsonNativeFieldsValid(database.db, navigation);
  const steerTargetRunId =
    /* kysely-allow-raw: CASE fences native decoding; the loop rechecks other rows. */
    sql<
      string | null
    >`CASE WHEN ${native} THEN ${jsonPathValue(database.db, navigation, sql.lit("$.message.__openclaw.steerTargetRunId"))} END`;
  const steers = getSessionKysely(database.db)
    .selectFrom("transcript_events")
    .select(transcriptEventJsonSql(database.db).as("event_json"))
    .where("session_id", "=", scope.sessionId)
    .where("seq", ">", owner.seq)
    .where((eb) => eb.or([eb.not(native), eb(steerTargetRunId, "=", runId)]));
  for (const row of iterateSqliteQuerySync(database.db, steers)) {
    const event: unknown = JSON.parse(row.event_json);
    const steer = asOptionalRecord(asOptionalRecord(event)?.message);
    if (
      asOptionalRecord(steer?.["__openclaw"])?.steerTargetRunId === runId &&
      sourceSessionKey(steer) !== sourceSessionKey(request)
    ) {
      return undefined;
    }
  }
  return recipient;
}
