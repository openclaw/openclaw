import { asOptionalRecord, readStringField } from "@openclaw/normalization-core/record-coerce";
import { executeSqliteQueryTakeFirstSync } from "../../infra/kysely-sync.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";

export function readSessionEntryInstanceId(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionKey: string,
): string | undefined {
  const row = executeSqliteQueryTakeFirstSync(
    database.db,
    getSessionKysely(database.db)
      .selectFrom("session_nodes")
      .select(["current_session_id", "entry_json"])
      .where("session_key", "=", sessionKey),
  );
  if (!row?.entry_json) {
    return undefined;
  }
  try {
    const sessionId = readStringField(asOptionalRecord(JSON.parse(row.entry_json)), "sessionId");
    return sessionId === row.current_session_id ? sessionId : undefined;
  } catch {
    return undefined;
  }
}
