import {
  publishTranscriptUpdate,
  type SessionTranscriptRuntimeTarget,
} from "../../config/sessions/session-accessor.js";
import { MAX_VISIBLE_MESSAGE_MAX_BYTES } from "../../config/sessions/session-accessor.sqlite-visible-cursor.js";
import { applyAssistantDeliveryDirectives } from "../../config/sessions/transcript-assistant-delivery.js";
import { isOwnedTranscriptPayload } from "../../config/sessions/transcript-json.js";
import { withOwnedSessionRestartAbortWrite } from "../../config/sessions/transcript-write-context.js";
import { createTranscriptMirrorMessage } from "../../config/sessions/transcript.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { Message } from "../../llm/types.js";
import { attachSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import { freezeJsonSnapshot } from "../../shared/immutable-data.js";
import { AGENT_RUN_RESTART_ABORT_ERROR_CODE } from "../run-termination.js";
import { sessionManagerReadMessageAnchor } from "./session-manager-message-anchor.js";
import { SessionManager } from "./session-manager.js";

export async function persistAgentSessionMessage(
  manager: SessionManager,
  message: Message,
  options: { invalidateSerializedPrefixCache: boolean },
): Promise<string | undefined> {
  applyAssistantDeliveryDirectives(message);
  const appendOptions = {
    invalidateSerializedPrefixCache: options.invalidateSerializedPrefixCache,
  };
  const append = () => manager.appendMessageAsync(message, appendOptions);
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

/** Tool runtimes need not hold the agent loop's manager. The writer selects the active parent. */
export async function appendSentMessageReceipt(params: {
  target: SessionTranscriptRuntimeTarget;
  config: OpenClawConfig;
  runId?: string;
  toolCallId: string;
  idempotencyKey?: string;
  text: string;
}) {
  const { target, config, runId, toolCallId, idempotencyKey, text } = params;
  const manager = await SessionManager.openBoundedAsync(target, {
    maxEvents: 1,
    maxBytes: MAX_VISIBLE_MESSAGE_MAX_BYTES,
  });
  const message = attachSessionTranscriptRunId(
    {
      ...createTranscriptMirrorMessage({
        content: [{ type: "text", text }],
        deliveryMirror: { kind: "message-tool-source-reply", final: false, toolCallId },
      }),
      idempotencyKey,
      provenance: { kind: "internal_system", sourceTool: "message" },
    },
    runId,
  );
  let fresh = false;
  const messageId = await manager.appendMessageAsync(message, {
    config,
    idempotencyLookup: "scan",
    beforeFreshMessageCommit: () => {
      fresh = true;
    },
  });
  if (messageId && fresh) {
    await publishTranscriptUpdate(target, {
      message,
      messageId,
      anchor: manager[sessionManagerReadMessageAnchor](messageId),
    });
  }
}
