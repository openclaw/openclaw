import { shouldAckReaction } from "openclaw/plugin-sdk/channel-feedback";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { getSenderIdentity } from "../../identity.js";
import type { AdmittedWebInboundMessage } from "../../inbound/types.js";
import { resolveWhatsAppReactionLevel } from "../../reaction-level.js";
import type { sendReactionWhatsApp } from "../../send.js";
import { resolveGroupActivationFor } from "./group-activation.js";

const DISABLED_REACTION = { status: "disabled" } as const;

export function resolveWhatsAppReactionTarget(params: {
  cfg: OpenClawConfig;
  msg: AdmittedWebInboundMessage;
  verbose: boolean;
}) {
  const messageId = params.msg.event.id;
  const accountId = params.msg.admission.accountId;
  const scope = params.cfg.messages?.ackReactionScope ?? "group-mentions";
  const emoji = params.cfg.messages?.ackReaction?.trim();
  if (
    !messageId ||
    !emoji ||
    scope === "off" ||
    scope === "none" ||
    resolveWhatsAppReactionLevel({ cfg: params.cfg, accountId }).level === "off"
  ) {
    return null;
  }

  const sender = getSenderIdentity(params.msg);
  const participant = sender.jid ?? sender.lid ?? undefined;
  return {
    scope,
    chatId: params.msg.platform.chatJid,
    messageId,
    emoji,
    reactionOptions: {
      verbose: params.verbose,
      fromMe: params.msg.platform.fromMe === true,
      ...(participant ? { participant } : {}),
      accountId,
      cfg: params.cfg,
    } satisfies Parameters<typeof sendReactionWhatsApp>[3],
  };
}

export async function resolveWhatsAppReactionEligibility(params: {
  cfg: OpenClawConfig;
  msg: AdmittedWebInboundMessage;
  agentId: string;
  sessionKey: string;
  verbose: boolean;
}) {
  const target = resolveWhatsAppReactionTarget(params);
  if (!target) {
    return DISABLED_REACTION;
  }
  const { scope, ...reaction } = target;
  const admission = params.msg.admission;
  const isGroup = admission.conversation.kind === "group";
  const activation = isGroup
    ? await resolveGroupActivationFor({
        cfg: params.cfg,
        accountId: admission.accountId,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        conversationId: admission.conversation.id,
      })
    : null;
  if (
    !shouldAckReaction({
      scope,
      isDirect: admission.conversation.kind === "direct",
      isGroup,
      isMentionableGroup: isGroup,
      canDetectMention: isGroup,
      effectiveWasMentioned:
        (params.msg.groupMention?.wasMentioned ?? params.msg.wasMentioned) === true,
      shouldBypassMention: activation === "always",
    })
  ) {
    return DISABLED_REACTION;
  }

  return { status: "prepared" as const, ...reaction };
}
