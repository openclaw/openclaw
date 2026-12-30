import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { expandAllowFromWithAccessGroups } from "../../plugin-sdk/access-groups.js";
import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "../../routing/session-key.js";
import { createCommandTurnContext, resolveCommandTurnContext } from "../command-turn-context.js";
import type { FinalizedMsgContext } from "../templating.js";

type ChannelSettings = {
  accounts?: Record<string, ChannelSettings>;
  groupSenderAllowFrom?: unknown;
};

function hasSenderList(account: ChannelSettings): boolean {
  return Object.hasOwn(account, "groupSenderAllowFrom");
}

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
  const accounts = Object.entries(root.accounts ?? {}).flatMap(([id, account]) =>
    normalizeAccountId(id) === accountId ? [account] : [],
  );
  if (accountId === DEFAULT_ACCOUNT_ID && !accounts.some(hasSenderList)) {
    accounts.push(root);
  }
  const lists = accounts.filter(hasSenderList).map((account) => account.groupSenderAllowFrom);
  if (lists.length === 0) {
    return true;
  }
  const sender = normalizeLowercaseStringOrEmpty(ctx.SenderId);
  for (const allowed of lists) {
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
