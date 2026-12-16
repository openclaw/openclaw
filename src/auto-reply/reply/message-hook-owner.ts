import { getLoadedChannelPluginForRead } from "../../channels/plugins/registry-loaded.js";
import { normalizeAnyChannelId } from "../../channels/registry.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readCommandSenderAdmission } from "../../gateway/operator-admission.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { resolveConfiguredCommandOwners } from "../command-owner-facts.js";
import { getCommandSenderAuthority } from "../command-sender-authority.js";
import { resolveSenderCandidates } from "../sender-identity.js";
import type { FinalizedMsgContext } from "../templating.js";

export function resolveInboundHookSenderIsOwner(
  ctx: FinalizedMsgContext,
  cfg: OpenClawConfig,
): boolean | undefined {
  if (typeof ctx.SenderIsOwner === "boolean") {
    return ctx.SenderIsOwner;
  }
  const channel = ctx.OriginatingChannel ?? ctx.Surface ?? ctx.Provider;
  const providerId = normalizeAnyChannelId(channel) ?? channel;
  const plugin = providerId ? getLoadedChannelPluginForRead(providerId) : undefined;
  const configuredOwners = resolveConfiguredCommandOwners(
    cfg,
    { channel, accountId: ctx.AccountId },
    { ownerComparison: true },
  );
  const senderCandidates = resolveSenderCandidates({
    cfg,
    plugin,
    accountId: ctx.AccountId,
    senderId: ctx.SenderId,
    senderE164: ctx.SenderE164,
    commandSenderId: getCommandSenderAuthority(ctx)?.(),
    from: ctx.From,
    chatType: ctx.ChatType,
    ownerComparison: true,
  });
  if (readCommandSenderAdmission(ctx, configuredOwners, senderCandidates).grant.owner) {
    return true;
  }
  const hasInternalAdmissionInput =
    isInternalMessageChannel(ctx.Provider) &&
    (ctx.TurnGrant !== undefined || Array.isArray(ctx.GatewayClientScopes));
  if (configuredOwners.length > 0 || hasInternalAdmissionInput) {
    return false;
  }
  return undefined;
}
