import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { ResolvedSqliteScope } from "./session-accessor.sqlite-scope.js";
import { readTranscriptEventAtSeqInTransaction } from "./session-accessor.sqlite-transcript-metadata-read.js";
import { readTranscriptContextVersionInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { readActiveForkPosition, readSharedForkPath } from "./session-fork-path.js";
import { canCopySessionForkProjection } from "./session-fork-projection-copy.js";
import { createSessionMessageCutReader } from "./session-message-cut-in-place.kernel.js";
import { planSharedSessionMessageCut } from "./session-message-cut-plan.js";
import type {
  SessionMessageCutIntent,
  SessionMessageCutResult,
} from "./session-message-cut.types.js";
import type { SharedMessageCutPath } from "./session-shared-fork-plan.js";
import { publishSharedTranscript } from "./session-shared-fork.js";
import { newTranscriptStorage } from "./transcript-storage-policy.js";
import { canShareTranscript } from "./transcript-v2-convert.worker.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export function forkSharedSessionAtMessage(
  database: OpenClawAgentDatabase,
  resolved: ResolvedSqliteScope,
  params: SessionMessageCutIntent & { mode: "fork" },
  currentEntry: SessionEntry,
  sourceRepositoryWorkspaceId?: string,
  prepared?: SharedMessageCutPath,
): SessionMessageCutResult | undefined {
  const sourceSessionId = currentEntry.sessionId;
  if (newTranscriptStorage() !== "v2" || !canShareTranscript(database.db, sourceSessionId)) {
    return undefined;
  }
  const source = readTranscriptContextVersionInTransaction(database, sourceSessionId);
  const sourceHead = source.rawSeq;
  if (sourceHead === null || !canCopySessionForkProjection(database, sourceSessionId, sourceHead)) {
    return undefined;
  }
  const position = readActiveForkPosition(database, sourceSessionId, params.entryId)?.position;
  const earlier =
    prepared?.sessionId === sourceSessionId && prepared.generation === source.generation
      ? prepared.path
      : undefined;
  const path = position
    ? readSharedForkPath(database, sourceSessionId, position, earlier)
    : undefined;
  const header = readTranscriptEventAtSeqInTransaction(database, sourceSessionId, 0)?.event;
  if (!path || !header) {
    return undefined;
  }
  const plan = planSharedSessionMessageCut(
    currentEntry,
    createSessionMessageCutReader(database, sourceSessionId),
    params,
    { header, leafEventId: path.leafEventId },
    sourceRepositoryWorkspaceId,
  );
  if (plan?.status !== "prepared") {
    return plan;
  }
  publishSharedTranscript(
    database,
    { ...resolved, sessionId: plan.result.entry.sessionId, sessionKey: params.targetKey },
    { sourceSessionId, sourceHead, header: plan.header, path },
  );
  return plan.result;
}
