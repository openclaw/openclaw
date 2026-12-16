import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { t } from "../../i18n/index.ts";
import { nextDraftRevision } from "../../lib/chat/outbox-store-draft-state.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { loadChatBranches } from "./chat-history-branches.ts";
import { setChatError } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import {
  formatTerminalChatSendAckError,
  isActiveLeafChangedError,
  isTerminalFailureChatSendAck,
} from "./chat-send-ack.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { requestChatSend } from "./chat-send-request.ts";
import { notifyChatDeliveryFailure, surfaceChatDeliveryFailure } from "./chat-send-support.ts";
import {
  loadCapturedChatComposerState,
  persistChatComposerState,
} from "./composer-draft-storage.ts";
import { chatComposerDraftStorageError } from "./composer-persistence-feedback.ts";
import { resolveChatComposerDurableScope } from "./composer-persistence-state.ts";
import { formatConnectError } from "./connect-error.ts";
import { loadDurableComposerStore } from "./durable-composer-persistence.ts";
import { adoptStartedChatRun } from "./run-lifecycle.ts";

export async function sendDictationAudio(
  host: ChatHost,
  params: Parameters<typeof requestChatSend>[1] & { dictationAudio: string; sessionKey: string },
  ownsDraft: () => boolean,
): Promise<boolean> {
  const connectionIsCurrent = captureChatConnectionOwner(host);
  const startedAt = Date.now();
  setChatError(host, null);
  let failure: string | undefined = t("chat.composer.dictationAudioUnconfirmed");
  try {
    const ack = await requestChatSend(host, params);
    if (!connectionIsCurrent()) {
      return false;
    }
    if (isTerminalFailureChatSendAck(ack)) {
      if (ack.status === "error" && !ack.stopReason) {
        failure = formatTerminalChatSendAckError(ack, "chat");
      }
      return false;
    }
    failure = undefined;
    if (ownsDraft()) {
      if (ack.status === "ok") {
        void loadChatHistory(host);
      } else if (!host.chatRunId) {
        adoptStartedChatRun(host, ack.runId, startedAt);
      }
    }
    return true;
  } catch (err) {
    if (connectionIsCurrent() && err instanceof GatewayRequestError) {
      if (isActiveLeafChangedError(err) && ownsDraft()) {
        failure = t("chat.sendErrors.activeLeafChanged");
        void Promise.all([loadChatHistory(host), loadChatBranches(host)]);
      } else {
        failure = formatConnectError(err);
      }
    }
    return false;
  } finally {
    if (failure && ownsDraft()) {
      setChatError(host, failure);
    }
    if (
      failure &&
      connectionIsCurrent() &&
      (!ownsDraft() || host.chatMetadataIsPresented?.() === false)
    ) {
      notifyChatDeliveryFailure(host, params.sessionKey, params.agentId, failure);
    }
  }
}

export async function clearHiddenRecordedDraft(
  host: ChatHost,
  scope: StoredChatOutboxScope,
  draft: string,
) {
  const { snapshot, revisions } = loadCapturedChatComposerState(host, scope);
  if (!snapshot || snapshot.draft !== draft) {
    return;
  }
  const durable = resolveChatComposerDurableScope(host, scope);
  const revision = nextDraftRevision(revisions.latestAttempt);
  const report = () =>
    surfaceChatDeliveryFailure(
      host,
      scope.sessionKey,
      scope.agentId,
      chatComposerDraftStorageError(),
    );
  if (
    !persistChatComposerState(host, scope.sessionKey, {
      agentId: scope.agentId,
      draft: "",
      mentions: [],
      goalMode: null,
      replyTarget: null,
      draftRevision: revision,
      expectedDraftRevision: revisions.committed,
    })
  ) {
    report();
    return;
  }
  if (durable) {
    try {
      const { writeDurableComposerDraft } = await loadDurableComposerStore();
      const result = await writeDurableComposerDraft(
        durable,
        { revision, text: "", attachments: [] },
        { expectedRevision: revisions.committed, writeId: generateUUID() },
      );
      if (result.status === "storage-failed") {
        report();
      }
    } catch {
      report();
    }
  }
}
