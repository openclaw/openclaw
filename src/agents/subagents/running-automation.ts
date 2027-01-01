import { getRuntimeConfig } from "../../config/config.js";
import type { OwedResult } from "../../sessions/owed.js";
import { markNetworkChildResult } from "../../sessions/session-controller.child-result.js";
import { resolveActiveReplyOperationForSessionId } from "../../sessions/session-controller.queries.js";
import { steerSessionControllerOperation } from "../../sessions/session-controller.steer.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";

/**
 * Hands a helper's result to an automation that is still at work. Once its turn is over there is
 * nothing to do here: the job waits for its helpers and passes their answers on itself.
 */
export async function tellRunningAutomation(
  { id, to, text, originFacts: { subagent } }: OwedResult,
  sessionId: string,
): Promise<void> {
  const operation = resolveActiveReplyOperationForSessionId(sessionId);
  if (!operation) {
    return;
  }
  await steerSessionControllerOperation({
    operation,
    text,
    options: {
      steeringMode: "all",
      isInboundUserMessage: false,
      allowPendingUserInputAnswer: false,
      childReport: true,
      waitForTranscriptCommit: true,
      userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
        input: {
          text,
          idempotencyKey: id,
          provenance: {
            kind: "internal_system",
            sourceTool: "exec",
            sourceRole: "subagent",
            turnTainted: subagent.turnTainted,
          },
        },
        target: {
          ...to,
          sessionId,
          expectedSessionId: sessionId,
          sessionEntry: undefined,
          config: getRuntimeConfig(),
        },
        onMessagePersisted: subagent.turnTainted
          ? () => markNetworkChildResult(operation)
          : undefined,
      }),
    },
  });
}
