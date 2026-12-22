import fs from "node:fs";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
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

const messageKey = (sessionId: string, messageId = "") => `${sessionId}\0${messageId}`;

function readFirstMessageId(file: string): string | undefined {
  for (const line of iterateJsonlLinesSync(file)) {
    const event: unknown = JSON.parse(line);
    if (event && !(isRecord(event) && event.type === "session")) {
      return readTranscriptEventIdentity(event)?.eventId ?? "";
    }
  }
  return undefined;
}

export function protectChatsMissingFromDatabase(
  artifacts: readonly RecoveryCleanupArtifact[],
  references: ReadonlyMap<string, readonly ArchiveReference[]>,
  env: NodeJS.ProcessEnv,
): void {
  const databases = new Map<string, Set<string>>();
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
          return [
            ...executeSqliteQuerySync(db, windows).rows.flatMap((row) =>
              row.message_id
                ? [row.session_id, messageKey(row.session_id, row.message_id)]
                : [row.session_id],
            ),
            ...executeSqliteQuerySync(db, archives).rows.flatMap((row) => [
              row.session_id,
              messageKey(row.session_id),
            ]),
          ];
        },
        { agentId: target.agentId, path: target.sqlitePath, env },
      );
      chats = new Set(read.found ? read.value : []);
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
  const isStored = (refs: readonly ArchiveReference[], sessionId: unknown, messageId?: string) =>
    typeof sessionId === "string" &&
    refs.some(({ target }) => {
      const chats = databaseChats(target);
      return messageId === undefined
        ? chats.has(sessionId)
        : chats.has(messageKey(sessionId, messageId)) || chats.has(messageKey(sessionId));
    });
  const isIndexedTranscriptStored = (
    refs: readonly ArchiveReference[],
    { target, move }: ArchiveReference,
    messageId?: string,
  ) => {
    const index = target.completedMoves.find((item) => item.kind === "legacy-store");
    const entry = index && move.sessionKey && readIndex(index.archivePath)[move.sessionKey];
    return (
      isRecord(entry) &&
      typeof entry.sessionFile === "string" &&
      path.basename(entry.sessionFile) === path.basename(move.sourcePath) &&
      isStored(refs, entry.sessionId, messageId)
    );
  };
  for (const item of artifacts) {
    const refs = references.get(item.path);
    const ref = refs?.[0];
    if (
      !refs ||
      !ref ||
      (item.outcome !== "candidate" && item.outcome !== "verification-required") ||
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
        const messageId = readFirstMessageId(item.path);
        problem =
          isStored(refs, sessionId, messageId) || isIndexedTranscriptStored(refs, ref, messageId)
            ? undefined
            : `Messages of this chat are not in the database of agent ${ref.target.agentId}.`;
      }
    } catch (error) {
      problem = `Could not check whether these chats are in the database: ${String(error)}.`;
    }
    if (problem) {
      item.outcome = "protected";
      item.reason = "chats-not-in-database";
      item.detail = `${problem} Chats you deleted are counted too. To bring them back, stop the Gateway and run: openclaw doctor --session-sqlite restore --session-sqlite-agent ${ref.target.agentId}`;
    }
  }
}
