import { isGatewayMainThread } from "../../infra/database-engine/admission-scope.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { SessionTranscriptReadScope } from "./session-accessor.sqlite-contract.js";
import {
  resolveSqliteTranscriptReadScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { isSharedTranscriptOnHost } from "./session-transcript-storage-facts.js";
import { SharedTranscriptSyncAccessError } from "./shared-transcript-error.js";

/** Refuses a synchronous plugin call on a V2 chat before it reads or changes history. */
export function assertTranscriptSyncAccess(
  scope: SessionTranscriptReadScope,
  method: string,
  replacement: string,
): void {
  if (!isGatewayMainThread()) {
    return;
  }
  const resolved = resolveSqliteTranscriptReadScope(scope);
  const database = openOpenClawAgentDatabase(toDatabaseOptions(resolved));
  if (isSharedTranscriptOnHost(database.db, resolved.sessionId)) {
    throw new SharedTranscriptSyncAccessError(method, replacement);
  }
}
