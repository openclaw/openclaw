import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { t } from "../../i18n/index.ts";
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
import { formatConnectError } from "./connect-error.ts";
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
  }
}
