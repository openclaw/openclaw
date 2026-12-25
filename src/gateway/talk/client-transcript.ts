import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { findSavedAssistantTranscriptReply } from "../../config/sessions/transcript-consult-reply.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  extractAssistantPhaseText,
  omitAssistantFallbackText,
} from "../../shared/chat-message-content.js";
import { stripAssistantInternalScaffolding } from "../../shared/text/assistant-internal-scaffolding.js";
import { appendClientVoiceTranscript } from "../../talk/client-voice-session.js";
import { projectChatDisplayMessage } from "../chat-display-projection.core.js";
import { isDashboardSessionTitleCandidate } from "../dashboard-session-title.js";
import { scheduleChatDashboardSessionTitle } from "../server-methods/chat-send-background.js";
import type { GatewayRequestContext } from "../server-methods/types.js";
import {
  readSessionMessageByIdAsync,
  readSessionMessagesAsync,
  type SessionTranscriptReadScope,
} from "../session-transcript-readers.js";
import { formatForLog } from "../ws-log.js";

export async function findTalkConsultReply(
  scope: SessionTranscriptReadScope,
  runId: string,
  answer: { messageId: string } | { text: string },
): Promise<{ id: string; text: string } | undefined> {
  const maxBytes = 256 * 1024;
  let messages: readonly unknown[];
  if ("messageId" in answer) {
    // A long readback can outlive the recent window, but never a session reset.
    const { message } = await readSessionMessageByIdAsync(scope, answer.messageId, {
      currentOnly: true,
      maxBytes,
    });
    if (!message) {
      return undefined;
    }
    messages = [message];
  } else {
    messages = await readSessionMessagesAsync(scope, { mode: "recent", maxMessages: 32, maxBytes });
  }
  // End Talk removes the live caption. Only a reply Chat can show may replace it.
  return findSavedAssistantTranscriptReply(messages, runId, answer, (message) => {
    // Match the full bounded result. The normal Chat preview can omit the distinguishing tail.
    const displayed = projectChatDisplayMessage(message, { maxChars: maxBytes });
    const text = extractAssistantPhaseText(omitAssistantFallbackText(displayed));
    return text && stripAssistantInternalScaffolding(text).trim() ? text : undefined;
  });
}

export async function appendTalkClientTranscript(
  params: Parameters<typeof appendClientVoiceTranscript>[0] & {
    config: OpenClawConfig;
    sessionTarget: { sessionKey: string; storePath: string };
  },
  context: GatewayRequestContext,
  writer?: Parameters<typeof appendClientVoiceTranscript>[1],
  append: typeof appendClientVoiceTranscript = appendClientVoiceTranscript,
): ReturnType<typeof appendClientVoiceTranscript> {
  const scope = { ...params.sessionTarget, agentId: params.agentId };
  const entry =
    params.role === "user" &&
    isDashboardSessionTitleCandidate({ sessionKey: scope.sessionKey, userMessage: params.text })
      ? await readSessionEntryReadOnlyInWorker(scope).catch((error: unknown) => {
          context.logGateway.warn(`Talk session title preparation failed: ${formatForLog(error)}`);
          return undefined;
        })
      : undefined;
  const result = await append(params, writer);
  if (entry) {
    scheduleChatDashboardSessionTitle({
      ...scope,
      admittedSessionId: entry.sessionId,
      cfg: params.config,
      context,
      request: { rawMessage: params.text, normalizedAttachments: [] },
    });
  }
  return result;
}
