import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { buildRunUserTurnIdempotencyKey } from "../../sessions/user-turn-transcript.metadata.js";

export function matchRunInput(
  message: Record<string, unknown>,
  runId: string,
  unfinished?: { replyRunId?: string },
) {
  const source = asOptionalRecord(message.provenance);
  const replyRunId = message.idempotencyKey === buildRunUserTurnIdempotencyKey(runId) && runId;
  const resumes =
    source?.sourceTool === "restart" &&
    (source.runId === runId ||
      (unfinished !== undefined && (unfinished.replyRunId ?? source.runId) === source.runId));
  return replyRunId || resumes ? { replyRunId: replyRunId || undefined } : undefined;
}
