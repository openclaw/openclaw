import { createHash } from "node:crypto";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readExactSessionEntryRow } from "../config/sessions/session-accessor.sqlite-entry-read.js";
import { findTranscriptEventMatchingInDatabase } from "../config/sessions/session-transcript-match-read.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { isEligibleRawContinuationBracketEventForRun } from "../sessions/transcript-visible-record.js";
import { SUBAGENT_CLEANUP_LATE_BRACKET_CONFLICT_MARKER } from "./late-subagent-bracket-fence.js";
import { withOpenClawAgentDatabaseReadOnly } from "./openclaw-agent-db-readonly.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import type { openOpenClawStateDatabase } from "./openclaw-state-db.js";

function decodeArchiveBytesSync(blob: Uint8Array, encoding: string): string {
  if (encoding === "zstd") {
    return Buffer.from(zstdDecompressSync(blob)).toString("utf8");
  }
  if (encoding === "gzip") {
    return Buffer.from(gunzipSync(blob)).toString("utf8");
  }
  return Buffer.from(blob).toString("utf8");
}

function archivedTranscriptHasEligibleRawBracket(
  blob: Uint8Array,
  encoding: string,
  expectedSha256: string,
  runId: string,
): boolean {
  const actualSha = createHash("sha256").update(blob).digest("hex");
  if (actualSha !== expectedSha256) {
    throw new Error("Archived transcript bytes do not match their registered hash.");
  }
  const text = decodeArchiveBytesSync(blob, encoding);
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (isEligibleRawContinuationBracketEventForRun(event, runId)) {
      return true;
    }
  }
  return false;
}

/**
 * Called INSIDE state.db's BEGIN IMMEDIATE transaction before committing a subagent_runs
 * row that newly publishes cleanupCompletedAt. Performs a deadlock-free WAL read on agent.db
 * covering BOTH hot transcript_events AND registered session_transcript_archives; if an
 * eligible raw continuation delegate bracket was committed before this state.db lock, throws
 * so cleanupCompletedAt is never published without custody.
 */
export function assertNoCommittedLateBracketBeforeCleanupPublish(
  stateDb: ReturnType<typeof openOpenClawStateDatabase>["db"],
  row: {
    run_id: string;
    child_session_key: string;
    payload_json: string;
  },
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload_json);
  } catch {
    return;
  }
  if (!isRecord(parsed)) {
    return;
  }
  const target =
    isRecord(parsed.parentCompletion) && parsed.parentCompletion.completionTarget === "parent"
      ? parsed.parentCompletion
      : parsed;
  if (
    typeof target.cleanupCompletedAt !== "number" ||
    typeof target.continuationBracketResolvedAt === "number" ||
    target.continuationElectionPending === true
  ) {
    return;
  }
  // Only guard transitions that NEWLY publish cleanupCompletedAt (not metadata updates
  // like continuationLateBracketScanAt on an already-cleaned legacy/held row).
  try {
    const existing: unknown = stateDb
      .prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
      .get(row.run_id);
    if (isRecord(existing) && typeof existing.payload_json === "string") {
      const prev: unknown = JSON.parse(existing.payload_json);
      if (isRecord(prev)) {
        const prevTarget =
          isRecord(prev.parentCompletion) && prev.parentCompletion.completionTarget === "parent"
            ? prev.parentCompletion
            : prev;
        if (typeof prevTarget.cleanupCompletedAt === "number") {
          return;
        }
      }
    }
  } catch {
    // Fall through to authoritative check if existing row cannot be read.
  }
  const execution = isRecord(target.execution) ? target.execution : undefined;
  const outcome = execution && isRecord(execution.outcome) ? execution.outcome : undefined;
  if (outcome?.status !== "ok") {
    return;
  }
  const transcriptTarget =
    execution && isRecord(execution.transcriptTarget) ? execution.transcriptTarget : undefined;
  const childIdentity = isRecord(target.childSessionIdentity)
    ? target.childSessionIdentity
    : undefined;
  const agentId =
    (typeof transcriptTarget?.agentId === "string" && transcriptTarget.agentId.trim()) ||
    (typeof target.childAgentId === "string" && target.childAgentId.trim()) ||
    parseAgentSessionKey(row.child_session_key)?.agentId;
  if (!agentId) {
    return;
  }
  const storePath =
    typeof transcriptTarget?.storePath === "string" && transcriptTarget.storePath.trim()
      ? transcriptTarget.storePath.trim()
      : undefined;
  const explicitSessionId =
    (typeof transcriptTarget?.sessionId === "string" && transcriptTarget.sessionId.trim()) ||
    (typeof childIdentity?.sessionId === "string" && childIdentity.sessionId.trim()) ||
    undefined;
  const read = withOpenClawAgentDatabaseReadOnly(
    (database) => {
      let sessionId = explicitSessionId;
      if (!sessionId && tableExists(database.db, "session_nodes")) {
        const canonicalSessionId = readExactSessionEntryRow(database, row.child_session_key)?.entry
          .sessionId;
        if (typeof canonicalSessionId === "string" && canonicalSessionId.trim()) {
          sessionId = canonicalSessionId.trim();
        }
      }
      if (!sessionId && tableExists(database.db, "session_nodes")) {
        const nodeRow: unknown = database.db
          .prepare("SELECT current_session_id FROM session_nodes WHERE session_key = ? LIMIT 1")
          .get(row.child_session_key);
        if (
          isRecord(nodeRow) &&
          typeof nodeRow.current_session_id === "string" &&
          nodeRow.current_session_id.trim()
        ) {
          sessionId = nodeRow.current_session_id.trim();
        }
      }
      if (!sessionId && tableExists(database.db, "session_windows")) {
        const entryRow: unknown = database.db
          .prepare("SELECT session_id FROM session_windows WHERE session_key = ? LIMIT 1")
          .get(row.child_session_key);
        if (
          isRecord(entryRow) &&
          typeof entryRow.session_id === "string" &&
          entryRow.session_id.trim()
        ) {
          sessionId = entryRow.session_id.trim();
        }
      }
      if (sessionId && tableExists(database.db, "transcript_events")) {
        const found = findTranscriptEventMatchingInDatabase(database, {
          target: {
            agentId,
            sessionKey: row.child_session_key,
            sessionId,
            databaseAgentId: agentId,
          },
          match: { kind: "earliest-raw-bracket", runId: row.run_id },
        });
        if (found?.event) {
          return true;
        }
      }
      if (tableExists(database.db, "session_transcript_archives")) {
        const archiveRows: unknown[] = sessionId
          ? database.db
              .prepare(
                "SELECT archive_blob, encoding, archive_sha256 FROM session_transcript_archives WHERE session_id = ? OR session_key = ? ORDER BY created_at ASC",
              )
              .all(sessionId, row.child_session_key)
          : database.db
              .prepare(
                "SELECT archive_blob, encoding, archive_sha256 FROM session_transcript_archives WHERE session_key = ? ORDER BY created_at ASC",
              )
              .all(row.child_session_key);
        for (const archiveRow of archiveRows) {
          if (
            isRecord(archiveRow) &&
            archiveRow.archive_blob instanceof Uint8Array &&
            typeof archiveRow.encoding === "string" &&
            typeof archiveRow.archive_sha256 === "string" &&
            archivedTranscriptHasEligibleRawBracket(
              archiveRow.archive_blob,
              archiveRow.encoding,
              archiveRow.archive_sha256,
              row.run_id,
            )
          ) {
            return true;
          }
        }
      }
      return false;
    },
    { agentId, ...(storePath ? { storePath } : {}) },
  );
  if (read.found && read.value) {
    throw new Error(
      `Cannot publish subagent cleanupCompletedAt: ${SUBAGENT_CLEANUP_LATE_BRACKET_CONFLICT_MARKER} for run ${row.run_id}`,
    );
  }
}
