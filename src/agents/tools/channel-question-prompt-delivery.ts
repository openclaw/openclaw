import {
  durableMessageBatchMayHaveReachedRecipient,
  sendDurableMessageBatchCore,
} from "../../channels/message/runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  isDeliverableMessageChannel,
  normalizeMessageChannel,
} from "../../utils/message-channel-normalize.js";
import type { QuestionPromptDelivery } from "./question-prompt-send.js";

export function createChannelQuestionPromptDelivery(params: {
  cfg: OpenClawConfig;
  channel?: string | null;
  to?: string | number | null;
  accountId?: string;
  threadId?: string | number | null;
}): QuestionPromptDelivery | undefined {
  const cfg = params.cfg;
  const channel = normalizeMessageChannel(params.channel);
  const to = params.to?.toString().trim();
  if (!channel || !to || !isDeliverableMessageChannel(channel)) {
    return undefined;
  }
  return {
    messageChannel: channel,
    send: async (payload, options) => {
      const send = await sendDurableMessageBatchCore({
        cfg,
        channel,
        to,
        accountId: params.accountId,
        threadId: params.threadId ?? undefined,
        payloads: [payload],
        bestEffort: false,
        durability: "required",
        deliveryRetryOwner: "caller",
        signal: options?.signal,
      });
      if (durableMessageBatchMayHaveReachedRecipient(send)) {
        return;
      }
      if (send.status === "failed") {
        throw send.error;
      }
      throw new Error(
        send.status === "suppressed"
          ? `question prompt delivery was suppressed: ${send.reason}`
          : "question prompt delivery did not reach the conversation",
      );
    },
  };
}
