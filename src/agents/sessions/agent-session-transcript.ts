import { applyAssistantDeliveryDirectives } from "../../config/sessions/transcript-assistant-delivery.js";
import { isOwnedTranscriptPayload } from "../../config/sessions/transcript-json.js";
import { withOwnedSessionRestartAbortWrite } from "../../config/sessions/transcript-write-context.js";
import type { Message } from "../../llm/types.js";
import { freezeJsonSnapshot } from "../../shared/immutable-data.js";
import { AGENT_RUN_RESTART_ABORT_ERROR_CODE } from "../run-termination.js";
import type { AppendPersistenceOptions } from "./session-manager-types.js";
import type { SessionManager } from "./session-manager.js";

export async function persistAgentSessionMessage(
  manager: SessionManager,
  message: Message,
  options: Pick<AppendPersistenceOptions, "invalidateSerializedPrefixCache" | "leading">,
): Promise<string | undefined> {
  applyAssistantDeliveryDirectives(message);
  const append = () => manager.appendMessageAsync(message, options);
  const entryId =
    message.role === "assistant" &&
    (message.stopReason === "aborted" || message.stopReason === "error") &&
    message.errorCode === AGENT_RUN_RESTART_ABORT_ERROR_CODE
      ? await withOwnedSessionRestartAbortWrite(manager.getSessionTarget(), append)
      : await append();
  if (message.role === "assistant" && !isOwnedTranscriptPayload(message)) {
    freezeJsonSnapshot(message);
  }
  return entryId;
}
