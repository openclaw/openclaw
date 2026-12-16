import type { ChatAppContextAttachment } from "../../../../packages/gateway-protocol/src/chat-app-context.js";
import type { ChatWorkContext } from "../../../../packages/gateway-protocol/src/chat-work-context.js";
import type {
  ChatSendIntent,
  QueueMode,
} from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { GATEWAY_STARTUP_ADMISSION_WAIT_MS } from "../../../../packages/gateway-protocol/src/startup-unavailable.js";
import { dictationAudioConsent } from "../../app/settings.ts";
import { t } from "../../i18n/index.ts";
import type { ChatAttachment, HumanMention } from "../../lib/chat/chat-types.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import {
  isUiGlobalSessionKey,
  normalizeAgentId,
  resolveUiSelectedSessionAgentId,
  resolveUiConversationIdentity,
} from "../../lib/sessions/session-key.ts";
import { assertUploadsEnabled } from "../../lib/uploads.ts";
import { buildChatApiAttachments } from "./attachment-api.ts";
import type { DictationAudio } from "./chat-dictation.ts";
import { isInitialChatHistoryUnavailable } from "./chat-history-state.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { chatProviderReviewRow } from "./chat-provider-review.ts";
import { normalizeChatSendAck, type ChatSendAck } from "./chat-send-ack.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { reconcileChatAccessProgram } from "./chat-session.ts";
import type { ChatState } from "./chat-state-contract.ts";

type ChatSendRouting = {
  sessionKey?: string;
  agentId?: string;
  sessionId?: string;
  intent?: ChatSendIntent;
};

export function resolveChatSendRouting(state: ChatHost, params: ChatSendRouting) {
  const sessionKey = params.sessionKey ?? state.sessionKey;
  const selectedAgentId = params.agentId
    ? normalizeAgentId(params.agentId)
    : resolveUiSelectedSessionAgentId(state);
  const currentSessionId = state.currentSessionId;
  const canReuseCurrentSessionId =
    sessionKey === state.sessionKey &&
    (!isUiGlobalSessionKey(sessionKey) ||
      (selectedAgentId !== undefined &&
        selectedAgentId === resolveUiSelectedSessionAgentId(state)));
  const routingSessionId =
    canReuseCurrentSessionId && typeof currentSessionId === "string" && currentSessionId.trim()
      ? currentSessionId.trim()
      : undefined;
  const sessionId = params.sessionId ?? (params.intent ? undefined : routingSessionId);
  const controlUiReconnectResume = Boolean(
    !params.intent && sessionId && state.reconnectResumeSessionId === sessionId,
  );
  return { selectedAgentId, sessionId, controlUiReconnectResume };
}

export async function requestChatSend(
  state: ChatHost,
  params: ChatSendRouting & {
    message: string;
    dictationAudio?: DictationAudio;
    onRequestStart?: (withAudio: boolean) => void;
    appContext?: ChatAppContextAttachment[];
    workContext?: ChatWorkContext;
    mentions?: readonly HumanMention[];
    attachments?: ChatAttachment[];
    runId: string;
    queueMode?: QueueMode;
    useTalkSettings?: true;
    replyToId?: string;
    expectedLeafEntryId?: string | null;
    widgetPrompt?: true;
  },
): Promise<ChatSendAck> {
  if (params.attachments?.length) {
    assertUploadsEnabled(state.uploadConfig);
  }
  const sessionKey = params.sessionKey ?? state.sessionKey;
  if (sessionKey === state.sessionKey && state.isRouteSessionPending?.()) {
    throw new Error(t("chat.thread.loading"));
  }
  const { selectedAgentId, sessionId, controlUiReconnectResume } = resolveChatSendRouting(
    state,
    params,
  );
  const row = chatProviderReviewRow(state, sessionKey, selectedAgentId);
  if (row?.providerReview) {
    throw new Error(t("chat.providerReview.pausedBody"));
  }
  const attachments = buildChatApiAttachments(params.attachments);
  const hasAudio = attachments?.some((attachment) =>
    attachment.mimeType.toLowerCase().startsWith("audio/"),
  );
  const request = chatOutboxOwner(state).admissions.beginRequest(
    state,
    resolveUiConversationIdentity(state, sessionKey, selectedAgentId),
    params.runId,
  );
  let payload: unknown;
  const client = state.client!;
  try {
    if (
      row &&
      (!sessionId || row.sessionId === sessionId) &&
      visibleSessionMatches(state, sessionKey, selectedAgentId)
    ) {
      const repair = reconcileChatAccessProgram(state, row, sessionKey);
      if (repair) {
        if (!(await repair)) {
          throw new Error(state.chatError ?? t("chat.modelControls.modelsUnavailable"));
        }
        request.signal.throwIfAborted();
      }
    }
    const recording =
      params.dictationAudio?.wavBase64 &&
      !params.dictationAudio.consent.aborted &&
      params.dictationAudio.consent === dictationAudioConsent()
        ? params.dictationAudio
        : undefined;
    if (recording) {
      assertUploadsEnabled(state.uploadConfig);
    }
    params.onRequestStart?.(Boolean(recording));
    payload = await client.request(
      "chat.send",
      {
        sessionKey,
        ...(isUiGlobalSessionKey(sessionKey) && selectedAgentId
          ? { agentId: selectedAgentId }
          : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(controlUiReconnectResume ? { __controlUiReconnectResume: true } : {}),
        message: params.message,
        ...(recording ? { dictationAudio: { wavBase64: recording.wavBase64 } } : {}),
        ...(params.workContext ? { workContext: params.workContext } : {}),
        ...(params.appContext ? { appContext: params.appContext } : {}),
        ...(params.mentions?.length ? { mentions: params.mentions } : {}),
        ...(params.useTalkSettings ? { useTalkSettings: true } : {}),
        ...(params.intent ? { intent: params.intent } : {}),
        deliver: false,
        ...(params.replyToId ? { replyToId: params.replyToId } : {}),
        ...(params.queueMode ? { queueMode: params.queueMode } : {}),
        ...(params.widgetPrompt ? { widgetPrompt: true } : {}),
        ...(params.expectedLeafEntryId !== undefined
          ? { expectedLeafEntryId: params.expectedLeafEntryId }
          : {}),
        idempotencyKey: params.runId,
        attachments,
      },
      {
        timeoutMs: hasAudio ? null : GATEWAY_STARTUP_ADMISSION_WAIT_MS,
        signal: request.signal,
        retainSentResultOnAbort: true,
      },
    );
  } finally {
    request.release();
  }
  if (controlUiReconnectResume) {
    state.reconnectResumeSessionId = null;
  }
  return normalizeChatSendAck(payload, params.runId);
}

export function resolveDisplayedLeafEntryId(state: ChatState): string | null | undefined {
  if (state.chatLoading || isInitialChatHistoryUnavailable(state)) {
    return undefined;
  }
  if (state.chatDisplayedLeafEntryId === null) {
    return null;
  }
  const leafEntryId = state.chatDisplayedLeafEntryId?.trim();
  return leafEntryId || undefined;
}
