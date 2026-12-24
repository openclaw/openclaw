import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { isIncognitoSessionKey } from "../../shared/incognito-session-key.js";
import {
  ensureTranscriptV2Schema,
  type TranscriptV2Database,
} from "../../state/openclaw-agent-transcript-v2-schema.js";
import { newTranscriptStorage, type TranscriptStorage } from "./transcript-storage-policy.js";

export type TranscriptStorageCreation = { transcriptStorage?: TranscriptStorage };

export function initializeTranscriptStorage(
  database: EngineConnection,
  scope: { sessionId: string; sessionKey: string },
  seq: number,
  creation: TranscriptStorageCreation,
): void {
  if (
    seq !== 0 ||
    isIncognitoSessionKey(scope.sessionKey) ||
    (creation.transcriptStorage ?? newTranscriptStorage()) !== "v2"
  ) {
    return;
  }
  ensureTranscriptV2Schema(database);
  executeSqliteQuerySync(
    database,
    getNodeSqliteKysely<TranscriptV2Database>(database)
      .insertInto("transcript_v2_heads")
      .values({ session_id: scope.sessionId })
      .onConflict((conflict) => conflict.column("session_id").doNothing()),
  );
}
