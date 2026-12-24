import fs from "node:fs";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import { getSessionKysely } from "../config/sessions/session-accessor.sqlite-scope.js";
import { readTranscriptEventIdentity } from "../config/sessions/session-accessor.sqlite-transcript-identity.js";
import { parseUsageCountedSessionIdFromFileName } from "../config/sessions/transcript-file-names.js";
import { executeSqliteQuerySync } from "../infra/kysely-sync.js";
import type {
  SessionSqliteMigrationMove,
  SessionSqliteMigrationTargetManifest,
} from "../infra/session-sqlite-migration-manifest.js";
import { iterateJsonlLinesSync } from "../infra/session-sqlite-migration-readers.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import type { RecoveryCleanupArtifact } from "./update-cleanup-types.js";

type Target = SessionSqliteMigrationTargetManifest;
type ArchiveReference = { target: Target; move: SessionSqliteMigrationMove };

const ARCHIVED = Symbol("archived");
type StoredChat = string | null | typeof ARCHIVED;

function containsMessage(file: string, messageId: string | null): boolean {
  let empty = true;
  for (const line of iterateJsonlLinesSync(file)) {
    const event: unknown = JSON.parse(line);
    if (event && !(isRecord(event) && event.type === "session")) {
      empty = false;
      if (messageId && readTranscriptEventIdentity(event)?.eventId === messageId) {
        return true;
      }
    }
  }
  return empty;
}

export function protectChatsMissingFromDatabase(
  artifacts: readonly RecoveryCleanupArtifact[],
  references: ReadonlyMap<string, readonly ArchiveReference[]>,
  env: NodeJS.ProcessEnv,
): void {
  const databases = new Map<string, Map<string, StoredChat>>();
  const indexes = new Map<string, Record<string, unknown>>();
  const databaseChats = (target: Target) => {
    let chats = databases.get(target.sqlitePath);
    if (!chats) {
      const read = withOpenClawAgentDatabaseReadOnly(
        ({ db }) => {
          const query = getSessionKysely(db);
          const windows = query
            .selectFrom("session_windows")
            .select((window) => [
              "session_id",
              window
                .selectFrom("transcript_event_identities as message")
                .select("message.event_id")
                .whereRef("message.session_id", "=", "session_windows.session_id")
                .where("message.event_type", "is distinct from", "session")
                .orderBy("message.seq")
                .limit(1)
                .as("message_id"),
            ]);
          const archives = query
            .selectFrom("session_transcript_archives")
            .select("session_id")
            .union(query.selectFrom("session_transcript_cold_archives").select("session_id"));
          return new Map<string, StoredChat>([
            ...executeSqliteQuerySync(db, windows).rows.map(
              (row) => [row.session_id, row.message_id] as const,
            ),
            ...executeSqliteQuerySync(db, archives).rows.map(
              (row) => [row.session_id, ARCHIVED] as const,
            ),
          ]);
        },
        { agentId: target.agentId, path: target.sqlitePath, env },
      );
      chats = read.found ? read.value : new Map();
      databases.set(target.sqlitePath, chats);
    }
    return chats;
  };
  const readIndex = (file: string) => {
    let index = indexes.get(file);
    if (!index) {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!isRecord(parsed)) {
        throw new Error("archived session index is not readable");
      }
      index = parsed;
      indexes.set(file, index);
    }
    return index;
  };
  const isStored = (refs: readonly ArchiveReference[], value: unknown, file?: string) => {
    const sessionId = readStringValue(value);
    return (
      sessionId !== undefined &&
      refs.some(({ target }) => {
        const chat = databaseChats(target).get(sessionId);
        return (
          chat !== undefined &&
          (file === undefined || chat === ARCHIVED || containsMessage(file, chat))
        );
      })
    );
  };
  const isIndexedTranscriptStored = (
    refs: readonly ArchiveReference[],
    { target, move }: ArchiveReference,
    file: string,
  ) => {
    const index = target.completedMoves.find((item) => item.kind === "legacy-store");
    const entry = index && move.sessionKey && readIndex(index.archivePath)[move.sessionKey];
    return (
      isRecord(entry) &&
      typeof entry.sessionFile === "string" &&
      path.basename(entry.sessionFile) === path.basename(move.sourcePath) &&
      isStored(refs, entry.sessionId, file)
    );
  };
  for (const item of artifacts) {
    const refs = references.get(item.path);
    const ref = refs?.[0];
    if (
      !refs ||
      !ref ||
      item.outcome !== "candidate" ||
      item.reason === "resume-pending-disposal"
    ) {
      continue;
    }
    let problem: string | undefined;
    try {
      if (ref.move.kind === "legacy-store") {
        const entries = Object.values(readIndex(item.path)).filter(isRecord);
        const missing = entries.filter((entry) => !isStored(refs, entry.sessionId)).length;
        problem = missing
          ? `${missing} of ${entries.length} chats are not in the database of agent ${ref.target.agentId}.`
          : undefined;
      } else if (ref.move.kind === "transcript") {
        const sessionId = parseUsageCountedSessionIdFromFileName(
          path.basename(ref.move.sourcePath),
        );
        problem =
          isStored(refs, sessionId, item.path) || isIndexedTranscriptStored(refs, ref, item.path)
            ? undefined
            : `Messages of this chat are not in the database of agent ${ref.target.agentId}.`;
      }
    } catch (error) {
      problem = `Could not check whether these chats are in the database: ${String(error)}.`;
    }
    if (problem) {
      item.outcome = "protected";
      item.reason = "chats-not-in-database";
      item.detail = `${problem} Chats you deleted are counted too.`;
    }
  }
}
