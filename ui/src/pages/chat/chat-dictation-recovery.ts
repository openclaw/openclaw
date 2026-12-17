import { t } from "../../i18n/index.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import {
  resolveUiConversationIdentity,
  uiConversationMatches,
} from "../../lib/sessions/session-key.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { registerDictationTurn } from "./chat-dictation.ts";
import { setChatError } from "./chat-history-state.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { captureOutboxPayloadOwner } from "./outbox-payloads.ts";

export function trackDictationTurn(
  host: ChatHost,
  submittedRunId: string,
  sessionKey: string,
  agentId: string | undefined,
  text: string,
) {
  const scope = resolveUiConversationIdentity(host, sessionKey, agentId);
  const sessionId = host.currentSessionId;
  const isCurrent = captureOutboxPayloadOwner(host, scope);
  const matches = (key: string, agent?: string) =>
    uiConversationMatches(host, scope.sessionKey, key, agent, scope.agentId);
  return registerDictationTurn(host, submittedRunId, {
    matches,
    recover(runId) {
      if (!isCurrent()) {
        return;
      }
      const visible = visibleSessionMatches(host, scope.sessionKey, scope.agentId);
      const currentId =
        (visible && host.currentSessionId) ||
        host.sessionsResult?.sessions.find((row) => matches(row.key, row.agentId))?.sessionId;
      if (
        (sessionId && currentId && sessionId !== currentId) ||
        host.sessions.deletionState(scope.sessionKey, scope.agentId, sessionId ?? undefined) ===
          "confirmed"
      ) {
        return;
      }
      const guidance = t("chat.sendErrors.dictationResend");
      if (
        visible &&
        (!host.chatRunId || host.chatRunId === runId) &&
        host.canRestoreComposer?.() &&
        !host.chatMessage &&
        !host.chatAttachments.length &&
        !host.chatReplyTarget &&
        !host.chatGoalDraftMode &&
        !host.chatQueuedEdit
      ) {
        host.chatMessage = text;
        host.composerDraftChanged?.();
        setChatError(host, guidance);
      } else {
        chatOutboxOwner(host).keep(
          host,
          scope,
          {
            id: generateUUID(),
            text,
            createdAt: Date.now(),
            sendRunId: runId,
            sendState: "failed",
            sendError: guidance,
          },
          true,
        );
      }
    },
  });
}
