import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { expandAllowFromWithAccessGroups } from "../../plugin-sdk/access-groups.js";
import { resolveChannelAccountEntry } from "../../routing/account-lookup.js";
import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "../../routing/session-key.js";
import { createCommandTurnContext, resolveCommandTurnContext } from "../command-turn-context.js";
import type { FinalizedMsgContext } from "../templating.js";

type ChannelSettings = {
  accounts?: Record<string, ChannelSettings>;
  groupSenderAllowFrom?: unknown;
};

function includesSender(senderId: string, allowed: unknown[]): boolean {
  return allowed.some(
    (id) => normalizeLowercaseStringOrEmpty(id).replace(/^qqbot:/, "") === senderId,
  );
}

export async function admitGroupSender(
  cfg: OpenClawConfig,
  ctx: FinalizedMsgContext,
): Promise<boolean> {
  const channel = normalizeLowercaseStringOrEmpty(ctx.Provider ?? ctx.Surface);
  const root: ChannelSettings | undefined = cfg.channels?.qqbot;
  if (channel !== "qqbot" || !root || ctx.ChatType === "direct") {
    return true;
  }
  const accountId = normalizeAccountId(ctx.AccountId);
  const account = resolveChannelAccountEntry(root.accounts, accountId, channel);
  const settings = accountId === DEFAULT_ACCOUNT_ID ? { ...root, ...account } : account;
  if (!settings || !Object.hasOwn(settings, "groupSenderAllowFrom")) {
    return true;
  }
  const allowed = settings.groupSenderAllowFrom;
  const sender = normalizeLowercaseStringOrEmpty(ctx.SenderId);
  if (!sender || !Array.isArray(allowed)) {
    return false;
  }
  const people = await expandAllowFromWithAccessGroups({
    cfg,
    allowFrom: allowed.filter((id) => typeof id === "string"),
    channel,
    accountId,
    senderId: sender,
    isSenderAllowed: includesSender,
  });
  if (!includesSender(sender, people)) {
    return false;
  }
  ctx.agentText = ctx.rawText?.trimStart().startsWith("/") ? ctx.rawText : ctx.Body;
  ctx.BodyForAgent = ctx.agentText;
  if (ctx.CommandInterpretationSuppressed !== true) {
    ctx.CommandAuthorized = true;
    const turn = resolveCommandTurnContext(ctx);
    ctx.CommandTurn = createCommandTurnContext(turn.source, { ...turn, authorized: true });
  }
  return true;
}
