import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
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
  readSessionMessagesAsync,
  type SessionTranscriptReadScope,
} from "../session-transcript-readers.js";
import { formatForLog } from "../ws-log.js";

export async function findTalkConsultReply(
  scope: SessionTranscriptReadScope,
  runId: string,
): Promise<{ id: string; text: string } | undefined> {
  const messages = await readSessionMessagesAsync(scope, {
    mode: "recent",
    maxMessages: 32,
    maxBytes: 256 * 1024,
  });
  for (const message of messages.toReversed()) {
    if (readSessionTranscriptRunId(message) !== runId) {
      continue;
    }
    // End Talk removes the live caption. Only a reply Chat can show may replace it.
    const displayed = projectChatDisplayMessage(message);
    if (displayed?.role !== "assistant") {
      continue;
    }
    const id = asOptionalRecord(displayed["__openclaw"])?.id;
    const text = extractAssistantPhaseText(omitAssistantFallbackText(displayed));
    if (typeof id === "string" && id && text && stripAssistantInternalScaffolding(text).trim()) {
      return { id, text };
    }
  }
  return undefined;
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
