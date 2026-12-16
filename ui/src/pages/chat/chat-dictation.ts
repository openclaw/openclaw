import {
  createSessionProjection,
  reduceSessionProjectionRunEvent,
} from "@openclaw/gateway-client/browser";
import { dictationAudioConsent } from "../../app/settings.ts";
import { t } from "../../i18n/index.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import {
  resolveUiConversationIdentity,
  uiConversationMatches,
} from "../../lib/sessions/session-key.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { setChatError } from "./chat-history-state.ts";
import type { ChatEventPayload } from "./chat-history.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { captureOutboxPayloadOwner } from "./outbox-payloads.ts";

export type DictationAudio = { wavBase64: string; consent: AbortSignal };

export async function supportsDictationAudio(host: ChatHost, sessionKey: string, agentId?: string) {
  const consent = dictationAudioConsent();
  if (!consent || !host.client) {
    return false;
  }
  try {
    const result = await host.client.request<{ supported: boolean }>("chat.dictationSupport", {
      sessionKey,
      ...(agentId ? { agentId } : {}),
    });
    return result?.supported === true && dictationAudioConsent() === consent;
  } catch {
    return false;
  }
}

type PendingDictation = {
  scope: ReturnType<typeof resolveUiConversationIdentity>;
  sessionId?: string | null;
  isCurrent: () => boolean;
  host: ChatHost;
  text: string;
};
const pending = new WeakMap<object, Map<string, PendingDictation>>();

export function trackDictationTurn(
  host: ChatHost,
  runId: string,
  sessionKey: string,
  agentId: string | undefined,
  text: string,
) {
  const scope = resolveUiConversationIdentity(host, sessionKey, agentId);
  const turn = {
    host,
    scope,
    sessionId: host.currentSessionId,
    isCurrent: captureOutboxPayloadOwner(host, scope),
    text,
  };
  const turns = pending.get(host) ?? new Map<string, PendingDictation>();
  pending.set(host, turns);
  turns.set(runId, turn);
  return (acceptedRunId?: string) => {
    if (turns.get(runId) !== turn) {
      return;
    }
    turns.delete(runId);
    if (acceptedRunId) {
      turns.set(acceptedRunId, turn);
    }
  };
}

export function settleDictationTurn(
  owner: object,
  event:
    | ChatEventPayload
    | { runId: string; sessionKey: string; agentId?: string; outcome: "done" | "interrupted" },
) {
  const { runId } = event;
  const turns = pending.get(owner);
  const turn = runId && turns?.get(runId);
  if (!turn) {
    return;
  }
  const { host, scope, sessionId, text } = turn;
  const matches = (key: string, agent?: string) =>
    uiConversationMatches(host, scope.sessionKey, key, agent, scope.agentId);
  if (!matches(event.sessionKey, event.agentId)) {
    return;
  }
  const status =
    "outcome" in event
      ? event.outcome
      : reduceSessionProjectionRunEvent(createSessionProjection(), event)?.currentRun?.status;
  if (!status || status === "streaming" || status === "yielded") {
    return;
  }
  turns?.delete(runId);
  if (status === "done" || status === "completed" || !turn.isCurrent()) {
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
}
