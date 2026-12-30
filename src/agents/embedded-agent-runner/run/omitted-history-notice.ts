import { BOUNDED_CONTEXT_NOTICE } from "../../../context-engine/transcript-byte-limit.js";
import { emitAgentEvent } from "../../../infra/agent-events.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { log } from "../logger.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

export async function reportOmittedHistory(
  attempt: Pick<EmbeddedRunAttemptParams, "runId" | "sessionKey" | "onAgentEvent">,
): Promise<void> {
  const event = {
    stream: "compaction" as const,
    data: { phase: "context_bounded" as const, message: BOUNDED_CONTEXT_NOTICE },
    ...(attempt.sessionKey ? { sessionKey: attempt.sessionKey } : {}),
  };
  emitAgentEvent({ runId: attempt.runId, ...event });
  try {
    await attempt.onAgentEvent?.(event);
  } catch (error) {
    log.warn(`Omitted history notice was not delivered: ${formatErrorMessage(error)}`);
  }
}
