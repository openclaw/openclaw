import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import type { ChatAppContextAttachment } from "../../../../packages/gateway-protocol/src/chat-app-context.js";
import type { ChatWorkContext } from "../../../../packages/gateway-protocol/src/chat-work-context.js";
import type {
  ChatSendIntent,
  QueueMode,
} from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { GATEWAY_STARTUP_ADMISSION_WAIT_MS } from "../../../../packages/gateway-protocol/src/startup-unavailable.js";
import { GatewayRequestError, toGatewayErrorInfo } from "../../api/gateway-connect-errors.ts";
import { pendingReconnectDispatch } from "../../app/connection-bootstrap.ts";
import { t } from "../../i18n/index.ts";
import type { ChatAttachment, HumanMention } from "../../lib/chat/chat-types.ts";
import { INTERRUPTED_SETTINGS_WAIT_ERROR } from "../../lib/chat/outbox-store-codec.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import {
  isUiGlobalSessionKey,
  normalizeAgentId,
  resolveUiSelectedSessionAgentId,
} from "../../lib/sessions/session-key.ts";
import { assertUploadsEnabled } from "../../lib/uploads.ts";
import { buildChatApiAttachments } from "./attachment-api.ts";
import {
  getAcceptedChatRetryTarget,
  getChatHistoryLoadState,
  isInitialChatHistoryUnavailable,
  reviewedChatRetryMatches,
} from "./chat-history-state.ts";
import { projectedPrompts, submittedChatLeaves } from "./chat-history-stream.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { chatProviderReviewRow, storedChatProviderReviewRow } from "./chat-provider-review.ts";
import { normalizeChatSendAck, type ChatSendAck } from "./chat-send-ack.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { reconcileChatAccessProgram } from "./chat-session.ts";
import { observeChatPickerPatches } from "./chat-settings-patches.ts";
import type { ChatState } from "./chat-state-contract.ts";

export function prepareChatSendSettings(
  state: ChatHost,
  sessionKey: string,
  agentId: string | undefined,
  sessionId: string | undefined,
  row = chatProviderReviewRow(state, sessionKey, agentId),
) {
  return row &&
    !row.providerReview &&
    (!sessionId || row.sessionId === sessionId) &&
    visibleSessionMatches(state, sessionKey, agentId)
    ? reconcileChatAccessProgram(state, row, sessionKey)
    : undefined;
}

export class PendingChatAdmission extends GatewayRequestError {
  constructor(
    error: GatewayRequestError,
    readonly expectedLeafEntryId: string | null | undefined,
    readonly lifecycleRevision: string | null | undefined,
  ) {
    super(toGatewayErrorInfo(error));
  }
}

export async function requestChatSend(
  state: ChatHost,
  params: {
    message: string;
    detachedCommand?: true;
    confirmedReset?: boolean;
    resentOnReconnect?: true;
    appContext?: ChatAppContextAttachment[];
    workContext?: ChatWorkContext;
    mentions?: readonly HumanMention[];
    attachments?: ChatAttachment[];
    runId: string;
    sessionKey?: string;
    agentId?: string;
    queueMode?: QueueMode;
    replacesQueued?: string;
    intent?: ChatSendIntent;
    useTalkSettings?: true;
    sessionId?: string;
    expectedSessionId?: string;
    retryLifecycleRevision?: string | null;
    replyToId?: string;
    expectedLeafEntryId?: string | null;
    settingsPrepared?: boolean;
    widgetPrompt?: true;
  },
  pickerScope: "live" | "stored" = "live",
): Promise<ChatSendAck> {
  if (params.attachments?.length) {
    assertUploadsEnabled(state.uploadConfig);
  }
  const sessionKey = params.sessionKey ?? state.sessionKey;
  if (sessionKey === state.sessionKey && state.isRouteSessionPending?.()) {
    throw new Error(t("chat.thread.loading"));
  }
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
  const row = chatProviderReviewRow(state, sessionKey, selectedAgentId);
  if (row?.providerReview) {
    throw new Error(t("chat.providerReview.pausedBody"));
  }
  const sessionId = params.sessionId ?? (params.intent ? undefined : routingSessionId);
  const targetId = params.expectedSessionId ?? (params.confirmedReset ? sessionId : undefined);
  const controlUiReconnectResume = Boolean(
    !params.intent && sessionId && state.reconnectResumeSessionId === sessionId,
  );
  const attachments = buildChatApiAttachments(params.attachments);
  const hasAudio = attachments?.some((attachment) =>
    attachment.mimeType.toLowerCase().startsWith("audio/"),
  );
  const waitForAudio = hasAudio && !params.detachedCommand && !params.confirmedReset;
  const owner = chatOutboxOwner(state);
  const request = owner.admissions.beginRequest(
    state,
    { sessionKey, agentId: selectedAgentId },
    params.runId,
  );
  const head = canReuseCurrentSessionId && state.chatQueue[0];
  let sent = head && head.sendRunId === params.runId && head.sessionId === sessionId && head;
  const target = canReuseCurrentSessionId ? getAcceptedChatRetryTarget(state) : undefined;
  const revision =
    sessionId && target?.sessionId === sessionId ? target.retryLifecycleRevision : undefined;
  let expectedLeafEntryId = params.expectedLeafEntryId;
  let payload: unknown;
  const client = state.client!;
  try {
    if (!params.settingsPrepared && row) {
      const repair = prepareChatSendSettings(state, sessionKey, selectedAgentId, sessionId, row);
      if (repair) {
        if (!(await repair)) {
          throw new Error(state.chatError ?? t("chat.modelControls.modelsUnavailable"));
        }
        request.signal.throwIfAborted();
        if (params.retryLifecycleRevision !== undefined) {
          let history = getChatHistoryLoadState(state);
          const picker = observeChatPickerPatches(state, sessionKey, selectedAgentId, pickerScope);
          try {
            for (;;) {
              const pending = picker.pending();
              let ready = true;
              if (pending) {
                ready = await pending;
              } else if (history.phase === "in-flight") {
                await history.promise;
              } else {
                break;
              }
              request.signal.throwIfAborted();
              if (!ready || picker.rejected()) {
                throw new Error(INTERRUPTED_SETTINGS_WAIT_ERROR);
              }
              history = getChatHistoryLoadState(state);
            }
          } finally {
            picker.dispose();
          }
          if (history.phase === "failed" && history.retryable) {
            throw new GatewayRequestError({
              code: "UNAVAILABLE",
              message: history.message,
              retryable: true,
            });
          }
          if (
            state.chatLoading ||
            !visibleSessionMatches(state, sessionKey, selectedAgentId) ||
            !reviewedChatRetryMatches(state, params)
          ) {
            throw new Error(t("chat.sendErrors.activeLeafChanged"));
          }
          if (
            expectedLeafEntryId !== undefined &&
            !params.expectedSessionId &&
            !(sent && sent.admissionPending)
          ) {
            expectedLeafEntryId = resolveDisplayedLeafEntryId(state) ?? null;
          }
        }
      }
    }
    const dispatch = pendingReconnectDispatch(client);
    const notify = state.onChatSendDispatched;
    const onSent =
      dispatch?.runId === params.runId
        ? dispatch.sent
        : notify && !params.detachedCommand && !params.intent
          ? () => notify(client, params.runId)
          : undefined;
    if (sent) {
      submittedChatLeaves.set(sent, (leaf) => Boolean(leaf) && leaf === expectedLeafEntryId);
    }
    payload = await client.request(
      "chat.send",
      {
        sessionKey,
        ...(isUiGlobalSessionKey(sessionKey) && selectedAgentId
          ? { agentId: selectedAgentId }
          : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(targetId ? { expectedSessionId: targetId } : {}),
        ...(controlUiReconnectResume ? { __controlUiReconnectResume: true } : {}),
        message: params.message,
        ...(params.workContext ? { workContext: params.workContext } : {}),
        ...(params.appContext ? { appContext: params.appContext } : {}),
        ...(params.mentions?.length ? { mentions: params.mentions } : {}),
        ...(params.useTalkSettings ? { useTalkSettings: true } : {}),
        ...(params.intent ? { intent: params.intent } : {}),
        deliver: false,
        ...(params.replyToId ? { replyToId: params.replyToId } : {}),
        ...(params.queueMode ? { queueMode: params.queueMode } : {}),
        ...(params.replacesQueued ? { replacesQueued: params.replacesQueued } : {}),
        ...(params.widgetPrompt ? { widgetPrompt: true } : {}),
        ...(expectedLeafEntryId !== undefined ? { expectedLeafEntryId } : {}),
        idempotencyKey: params.runId,
        attachments,
      },
      {
        timeoutMs: waitForAudio ? null : GATEWAY_STARTUP_ADMISSION_WAIT_MS,
        ...(params.confirmedReset && { confirmedReset: true }),
        signal: request.signal,
        ...(onSent ? { onSent } : {}),
        ...(params.detachedCommand
          ? { detachedCommand: true }
          : params.resentOnReconnect
            ? { resentOnReconnect: true }
            : {}),
        retainSentResultOnAbort: true,
      },
    );
  } catch (err) {
    sent = err instanceof GatewayProtocolRequestTimeoutError && err.requestSent && sent;
    if (
      err instanceof GatewayRequestError &&
      err.gatewayCode === "UNAVAILABLE" &&
      err.retryable &&
      err.message === "Chat input is being admitted; retry the same request."
    ) {
      throw new PendingChatAdmission(err, expectedLeafEntryId, revision);
    }
    throw err;
  } finally {
    const hit = sent && projectedPrompts.get(sent);
    if (hit && !["error", "timeout"].includes(normalizeChatSendAck(payload, params.runId).status)) {
      owner.savedInputs.set(hit.item.id, hit);
    }
    expectedLeafEntryId = undefined;
    request.release();
  }
  if (controlUiReconnectResume) {
    state.reconnectResumeSessionId = null;
  }
  return normalizeChatSendAck(payload, params.runId);
}

// Stored scopes aggregate blockers only; live metadata repair keeps its exact row owner.
export async function requestStoredChatSend(
  state: ChatHost,
  params: Parameters<typeof requestChatSend>[1],
): Promise<ChatSendAck> {
  const key = params.sessionKey ?? state.sessionKey;
  if (storedChatProviderReviewRow(state, key, params.agentId)?.providerReview) {
    throw new Error(t("chat.providerReview.pausedBody"));
  }
  return requestChatSend(state, params, "stored");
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
