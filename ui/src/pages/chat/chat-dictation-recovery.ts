import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import {
  resolveUiConversationIdentity,
  resolveStoredUiConversationIdentity,
  uiConversationMatches,
} from "../../lib/sessions/session-key.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { recoveredDictationDelivery, registerDictationTurn } from "./chat-dictation.ts";
import { setChatError } from "./chat-history-state.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { captureOutboxPayloadOwner } from "./outbox-payloads.ts";

export function trackDictationTurn(
  host: ChatHost,
  submittedRunId: string,
  sessionKey: string,
  agentId: string | undefined,
  transcript: string,
) {
  const scope = resolveUiConversationIdentity(host, sessionKey, agentId);
  const sessionId = host.currentSessionId ?? null;
  const isCurrent = captureOutboxPayloadOwner(host, scope);
  const matches = (key: string, agent?: string, id?: string) =>
    (!sessionId || !id || id === sessionId) &&
    uiConversationMatches(host, scope.sessionKey, key, agent, scope.agentId);
  return registerDictationTurn(host, submittedRunId, {
    text: transcript,
    matches,
    recover(runId, text, guidance) {
      if (!isCurrent()) {
        return undefined;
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
        return undefined;
      }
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
        return {
          current: () =>
            isCurrent() &&
            visibleSessionMatches(host, scope.sessionKey, scope.agentId) &&
            (host.currentSessionId ?? null) === sessionId &&
            host.chatError === guidance &&
            host.lastError === guidance,
          replace: (next) => setChatError(host, next),
        };
      }
      const id = generateUUID();
      const delivery = recoveredDictationDelivery(guidance);
      const outbox = chatOutboxOwner(host);
      outbox.keep(
        host,
        resolveStoredUiConversationIdentity(host, scope.sessionKey, scope.agentId),
        { id, text, createdAt: Date.now(), routingSessionKey: scope.sessionKey, ...delivery },
        true,
      );
      return {
        queueId: id,
        current: () => isCurrent() && outbox.hasVolatile(host, id),
        replace(next) {
          outbox.change(host, id, (item) =>
            item.sendRunId === delivery.sendRunId &&
            item.sendState === "failed" &&
            item.sendError === guidance
              ? { ...item, sendError: next }
              : item,
          );
        },
      };
    },
  });
}
