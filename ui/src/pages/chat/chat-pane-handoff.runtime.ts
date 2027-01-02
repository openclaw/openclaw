import { t } from "../../i18n/index.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { sameQueuedDeliveryVersion } from "../../lib/chat/outbox-store-codec.ts";
import type { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  getChatHistoryLoadState,
  isInitialChatHistoryUnavailable,
  setChatError,
} from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import type { chatOutboxOwner } from "./chat-outbox-owner.ts";
import type { PaneSessionHandoff } from "./chat-pane-handoff-lifecycle.ts";
import { resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { deliverChatQueueItem } from "./chat-send-delivery.ts";
import { reconnectSafeQueuedSendState } from "./chat-send-eligibility.ts";
import { formatChatQueueAdmissionError } from "./chat-send-support.ts";
import { getChatComposerState } from "./components/chat-composer-state.ts";
import type { CreatedComposerQueue } from "./creation-composer-handoff.ts";
import {
  outboxPayloadError,
  prepareOutboxPayload,
  retireOutboxPayload,
} from "./outbox-payloads.ts";

export function sendDraftSessionHandoff(
  sessionKey: string,
  draft: string,
): NonNullable<PaneSessionHandoff["send"]> {
  return async (state, pane) => {
    const composer = getChatComposerState(pane.presentationId);
    const editRevision = composer.editRevision;
    await Promise.resolve();
    const presentationOwner = pane.headerOutcomeOwner;
    const connectionIsCurrent = captureChatConnectionOwner(state);
    const sessions = state.sessions;
    const attachments = state.chatAttachments;
    const mentions = state.chatMentions;
    const goalMode = state.chatGoalDraftMode;
    const replyTarget = state.chatReplyTarget;
    const isCurrent = () =>
      pane.state === state &&
      state.sessionKey === sessionKey &&
      pane.isConnected &&
      pane.active &&
      pane.ownsHeaderOutcome(presentationOwner) &&
      composer.editRevision === editRevision &&
      connectionIsCurrent() &&
      state.sessions === sessions &&
      state.chatMessage === draft &&
      state.chatAttachments === attachments &&
      state.chatMentions === mentions &&
      state.chatGoalDraftMode === goalMode &&
      state.chatReplyTarget === replyTarget;
    if (!isCurrent()) {
      return;
    }
    const load = getChatHistoryLoadState(state);
    const ready =
      load.phase === "in-flight"
        ? load.promise
        : load.phase === "idle" && isInitialChatHistoryUnavailable(state)
          ? loadChatHistory(state, { startup: true, deferBranches: true })
          : Promise.resolve();
    try {
      await ready;
      if (isCurrent() && !isInitialChatHistoryUnavailable(state)) {
        await pane.state?.handleSendChat();
      }
    } catch (error: unknown) {
      if (isCurrent()) {
        setChatError(state, formatUiError(error));
      }
    }
  };
}

export async function admitCreatedComposerInputs({
  host,
  owner,
  captured,
  current,
  transfer,
  staged,
  submitting,
}: {
  host: ChatHost;
  owner: ReturnType<typeof chatOutboxOwner>;
  captured: ReturnType<typeof captureChatOutboxAdmission>;
  current: () => boolean;
  transfer: CreatedComposerQueue;
  staged: ChatQueueItem[];
  submitting: boolean;
}): Promise<boolean> {
  const admitted: ChatQueueItem[] = [];
  let failure: string | undefined;
  for (const item of staged) {
    if (!current()) {
      return false;
    }
    const before = owner.locate(host, item.id);
    if (!before || !sameQueuedDeliveryVersion(before.item, item)) {
      continue;
    }
    if (before.durable) {
      admitted.push(before.item);
      continue;
    }
    try {
      const payload = await prepareOutboxPayload(host, item);
      const retained = current() ? owner.locate(host, item.id)?.item : undefined;
      if (!current() || !retained || !sameQueuedDeliveryVersion(retained, item)) {
        if (payload.status === "ready") {
          retireOutboxPayload(payload.update);
        }
        if (!current()) {
          return false;
        }
        continue;
      }
      if (payload.status === "failed") {
        const error = outboxPayloadError(payload.reason);
        if (!submitting) {
          failure = error;
        }
        owner.change(
          host,
          item.id,
          (entry) => ({
            ...entry,
            sendState: submitting ? "failed" : entry.sendState,
            sendError: error,
          }),
          true,
        );
        continue;
      }
      const prepared = {
        ...item,
        ...payload.update,
        ...(submitting
          ? {
              sendRunId: item.sendRunId ?? generateUUID(),
              sendState: reconnectSafeQueuedSendState(host),
            }
          : {}),
      };
      const result = owner.admit(host, captured, prepared);
      if (result === "admitted") {
        admitted.push(prepared);
        continue;
      }
      if (submitting && result !== "unverified" && !prepared.attachments?.length) {
        admitted.push(owner.keep(host, captured.scope, prepared, true));
        owner.admissions.release(item.id);
        continue;
      }
      failure = formatChatQueueAdmissionError(result, false);
      if (submitting) {
        if (result !== "unverified") {
          owner.keep(
            host,
            captured.scope,
            { ...prepared, sendState: "failed", sendError: failure },
            true,
          );
        }
      } else if (result === "unverified") {
        owner.change(host, item.id, (entry) => ({ ...entry, sendError: failure }));
      } else {
        retireOutboxPayload(prepared);
        owner.change(
          host,
          item.id,
          (entry) => ({ ...entry, attachmentPayload: undefined, sendError: failure }),
          true,
        );
      }
    } catch (error) {
      if (submitting) {
        throw error;
      }
      failure = formatUiError(error);
      if (current()) {
        owner.change(host, item.id, (entry) => ({ ...entry, sendError: failure }), true);
      }
    }
  }
  if (!current()) {
    return false;
  }
  if (failure) {
    setChatError(host, failure);
  } else if (submitting) {
    for (const item of admitted) {
      host.autoRetryRunId = item.sendRunId;
      await deliverChatQueueItem(host, item, {
        routingSessionKey: transfer.sessionKey,
        storageMode: owner.hasVolatile(host, item.id) ? "memory" : "durable",
        userInitiated: true,
      });
    }
  } else if (!transfer.initialRejected) {
    const updates = admitted
      .filter((item) => owner.locate(host, item.id))
      .map(({ id }) => ({
        id,
        update: (item: ChatQueueItem): ChatQueueItem => ({
          ...item,
          sendState: "waiting-idle",
          sendError: undefined,
        }),
      }));
    if (updates.length && !owner.update(host, updates)) {
      setChatError(host, t("newSession.followUpsAdmissionFailed"));
    } else {
      void resumeStoredChatOutboxes(host);
    }
  }
  return true;
}
