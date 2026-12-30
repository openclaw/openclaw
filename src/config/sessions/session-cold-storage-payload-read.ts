import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import {
  iterateSessionColdRecords,
  readSessionColdChunks,
  readVerifiedSessionColdChunk,
  readVerifiedSessionColdChunks,
} from "./session-cold-storage-chunks.js";
import { decodeSessionColdRecords, SessionColdArchiveError } from "./session-cold-storage-codec.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import type { InheritedTranscriptMessage } from "./session-transcript-anchor-read.types.js";
import { readInheritedThrough } from "./transcript-header.js";
import { projectTranscriptNavigationFields } from "./transcript-navigation-fields.js";

export function hasArchivedRecordingInput(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
  key: string,
) {
  const archive = readSessionColdTranscript(database.db, sessionId);
  if (!archive) {
    return false;
  }
  for (const record of iterateSessionColdRecords(database.db, database.path, archive)) {
    if (record.kind === "identity" && record.row.message_idempotency_key === key) {
      return true;
    }
  }
  return false;
}

export function createSessionColdPayloadReader(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
) {
  const archive = readSessionColdTranscript(database.db, sessionId);
  if (!archive) {
    return undefined;
  }
  const chunks = readSessionColdChunks(database.db, archive);
  let loadedIndex: number | undefined;
  let payloads = new Map<number, string>();
  return (seq: number): string => {
    let low = 0;
    let high = chunks.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (chunks[middle]!.last_seq < seq) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    const chunk = chunks[low];
    if (chunks.length && (!chunk || seq < chunk.first_seq)) {
      throw new Error("Cold transcript payload is absent from the verified manifest");
    }
    const index = chunk?.chunk_index ?? -1;
    if (loadedIndex !== index) {
      payloads = new Map();
      const selected = readVerifiedSessionColdChunk(database.db, database.path, archive, chunk);
      for (const record of decodeSessionColdRecords(selected.bytes, selected.archive)) {
        if (record.kind === "event") {
          payloads.set(record.row.seq, record.row.event_json);
        }
      }
      loadedIndex = index;
    }
    const payload = payloads.get(seq);
    if (payload === undefined) {
      throw new Error("Cold transcript payload is absent from its verified chunk");
    }
    return payload;
  };
}

export function readSessionColdForkPrefix(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  { sessionId, messageId }: InheritedTranscriptMessage,
) {
  const archive = readSessionColdTranscript(database.db, sessionId);
  if (!archive) {
    return undefined;
  }
  let header: unknown;
  let remaining = new Set<string>();
  let idempotencyKey: string | null = null;
  const navigation: Record<string, unknown>[] = [];
  try {
    for (const chunk of readVerifiedSessionColdChunks(database.db, database.path, archive)) {
      try {
        for (const record of decodeSessionColdRecords(chunk.bytes, chunk.archive)) {
          if (record.kind === "identity" && record.row.event_id === messageId) {
            idempotencyKey = record.row.message_idempotency_key;
          } else if (record.kind === "event" && record.row.seq === 0) {
            header = JSON.parse(record.row.event_json);
            remaining = new Set(readInheritedThrough(header));
          } else if (record.kind === "event" && remaining.size > 0) {
            const event = asOptionalRecord(JSON.parse(record.row.event_json));
            if (event) {
              navigation.push(projectTranscriptNavigationFields(event));
              if (typeof event.id === "string") {
                remaining.delete(event.id);
              }
            }
          }
        }
      } catch (cause) {
        throw new SessionColdArchiveError("Cold transcript archive contains invalid records", {
          cause,
        });
      }
      if (remaining.size === 0) {
        break;
      }
    }
  } catch (error) {
    if (!(error instanceof SessionColdArchiveError)) {
      throw error;
    }
    createSubsystemLogger("sessions/history-worker").warn(error.message, { sessionId });
    return undefined;
  }
  return { header, navigation, idempotencyKey };
}
