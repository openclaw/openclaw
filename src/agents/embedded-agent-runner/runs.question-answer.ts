import { createMessageInjectionAuthority } from "../../auto-reply/reply/message-injection-authority.js";
import { logMessageQueuedWithBacklogPolicy } from "../../logging/diagnostic-runtime.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { noteSteeringHandoff } from "../../sessions/session-controller.original-reply.js";
import {
  getAttachedBackendAttachment,
  isCurrentSessionControllerOperation,
} from "../../sessions/session-controller.state.js";
import { getControllerEmbeddedAttachment } from "./run-state.js";

function logActiveRunMessageAccepted(sessionId: string): void {
  logMessageQueuedWithBacklogPolicy(
    {
      sessionId,
      source: "embedded-agent-runner",
    },
    false,
  );
}

export async function claimPendingEmbeddedAgentQuestionAnswer(
  operation: ReplyOperation,
  text: string,
): Promise<{ runId: string } | null> {
  const registration = getControllerEmbeddedAttachment(operation);
  const backendAttachment = getAttachedBackendAttachment(operation);
  const handle = registration?.handle;
  const guarded = handle?.messageInjectionV2;
  if (!handle?.runId?.trim() || guarded?.version !== 2 || !guarded.claimPendingUserInputAnswer) {
    return null;
  }
  const runId = handle.runId;
  let isCurrent: () => boolean;
  try {
    isCurrent = () =>
      isCurrentSessionControllerOperation(operation) &&
      getControllerEmbeddedAttachment(operation) === registration &&
      getAttachedBackendAttachment(operation) === backendAttachment;
    registration?.toolAuthority?.assertActive();
    if (!guarded.isAvailable() || !isCurrent()) {
      return null;
    }
  } catch {
    return null;
  }
  const assertCurrent = createMessageInjectionAuthority(() => {
    registration?.toolAuthority?.assertActive();
    return isCurrent();
  });
  noteSteeringHandoff(operation);
  const claimed = await guarded.claimPendingUserInputAnswer(
    text,
    { isInboundUserMessage: true },
    assertCurrent,
    "run",
  );
  if (!claimed) {
    return null;
  }
  logActiveRunMessageAccepted(operation.sessionId);
  return { runId };
}
