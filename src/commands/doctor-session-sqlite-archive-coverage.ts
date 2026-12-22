import fs from "node:fs";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getSessionKysely } from "../config/sessions/session-accessor.sqlite-scope.js";
import { parseUsageCountedSessionIdFromFileName } from "../config/sessions/transcript-file-names.js";
import { executeSqliteQuerySync } from "../infra/kysely-sync.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import type { RecoveryArtifactReference } from "./doctor-session-sqlite-recovery-inventory.js";
import type { RecoveryCleanupArtifact } from "./update-cleanup-types.js";

type Target = RecoveryArtifactReference["target"];

export function protectChatsMissingFromDatabase(
  artifacts: readonly RecoveryCleanupArtifact[],
  references: ReadonlyMap<string, readonly RecoveryArtifactReference[]>,
  env: NodeJS.ProcessEnv,
): void {
  const databases = new Map<string, Set<string>>();
  const indexes = new Map<string, Record<string, unknown>>();
  const databaseSessionIds = (target: Target) => {
    let ids = databases.get(target.sqlitePath);
    if (!ids) {
      const read = withOpenClawAgentDatabaseReadOnly(
        ({ db }) => {
          const query = getSessionKysely(db);
          return [
            ...executeSqliteQuerySync(db, query.selectFrom("session_windows").select("session_id"))
              .rows,
            ...executeSqliteQuerySync(
              db,
              query.selectFrom("session_transcript_archives").select("session_id"),
            ).rows,
          ];
        },
        { agentId: target.agentId, path: target.sqlitePath, env },
      );
      ids = new Set(read.found ? read.value.map((row) => row.session_id) : []);
      databases.set(target.sqlitePath, ids);
    }
    return ids;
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
  const isStored = (refs: readonly RecoveryArtifactReference[], sessionId: unknown) =>
    typeof sessionId === "string" &&
    refs.some(({ target }) => databaseSessionIds(target).has(sessionId));
  const isIndexedTranscriptStored = (
    refs: readonly RecoveryArtifactReference[],
    { target, move }: RecoveryArtifactReference,
  ) => {
    const index = target.completedMoves.find((item) => item.kind === "legacy-store");
    const entry = index && move.sessionKey && readIndex(index.archivePath)[move.sessionKey];
    return (
      isRecord(entry) &&
      typeof entry.sessionFile === "string" &&
      path.basename(entry.sessionFile) === path.basename(move.sourcePath) &&
      isStored(refs, entry.sessionId)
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
        problem =
          isStored(refs, sessionId) || isIndexedTranscriptStored(refs, ref)
            ? undefined
            : `This chat is not in the database of agent ${ref.target.agentId}.`;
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
