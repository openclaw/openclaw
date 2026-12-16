import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import {
  isConfiguredCommandOwner,
  resolveConfiguredCommandOwners,
} from "../command-owner-facts.js";
import type { FinalizedMsgContext } from "../templating.js";

export function resolveInboundHookSenderIsOwner(
  ctx: FinalizedMsgContext,
  cfg: OpenClawConfig,
): boolean | undefined {
  if (typeof ctx.SenderIsOwner === "boolean") {
    return ctx.SenderIsOwner;
  }
  if (getCommandOwnerAuthority(ctx)?.isCurrent() === true) {
    return true;
  }
  const channel = ctx.OriginatingChannel ?? ctx.Surface ?? ctx.Provider;
  const configuredOwners = resolveConfiguredCommandOwners(
    cfg,
    { channel, accountId: ctx.AccountId },
    { ownerComparison: true },
  );
  if (configuredOwners.length === 0) {
    return undefined;
  }
  return isConfiguredCommandOwner(cfg, {
    channel,
    accountId: ctx.AccountId,
    senderId: ctx.SenderId,
    senderE164: ctx.SenderE164,
  });
}
