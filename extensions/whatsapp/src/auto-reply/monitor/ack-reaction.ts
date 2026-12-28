import {
  createAckReactionHandle,
  type AckReactionHandle,
} from "openclaw/plugin-sdk/channel-feedback";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import type { AdmittedWebInboundMessage } from "../../inbound/types.js";
import { sendReactionWhatsApp } from "../../send.js";
import { formatError } from "../../session.js";
import {
  resolveWhatsAppReactionEligibility,
  resolveWhatsAppReactionTarget,
} from "./reaction-eligibility.js";

export async function maybeSendAckReaction(params: {
  cfg: OpenClawConfig;
  msg: AdmittedWebInboundMessage;
  agentId: string;
  sessionKey: string;
  verbose: boolean;
  warn: (obj: object, msg: string) => void;
}): Promise<AckReactionHandle | null> {
  const eligibility = await resolveWhatsAppReactionEligibility(params);
  if (eligibility.status === "disabled") {
    return null;
  }
  const { chatId, messageId, emoji, reactionOptions } = eligibility;

  return createAckReactionHandle({
    ackReactionValue: emoji,
    send: () => sendReactionWhatsApp(chatId, messageId, emoji, reactionOptions),
    remove: () => sendReactionWhatsApp(chatId, messageId, "", reactionOptions),
    onSendError: (err) => {
      params.warn(
        {
          error: formatError(err),
          chatId,
          messageId,
        },
        "failed to send ack reaction",
      );
    },
  });
}

export async function maybeSendJoinedReaction(
  params: Parameters<typeof resolveWhatsAppReactionTarget>[0] & {
    ackReaction?: AckReactionHandle | null;
  },
): Promise<void> {
  const target = resolveWhatsAppReactionTarget(params);
  if (target?.scope !== "group-mentions" || (await params.ackReaction?.ackReactionPromise)) {
    return;
  }
  const { chatId, messageId, reactionOptions } = target;
  try {
    await sendReactionWhatsApp(chatId, messageId, "👍", reactionOptions);
  } catch (err) {
    logVerbose(`whatsapp: joined reaction failed for ${chatId}/${messageId}: ${formatError(err)}`);
  }
}
