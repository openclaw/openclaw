import { createActionGate, readStringParam } from "openclaw/plugin-sdk/channel-actions";
import type { ChannelMessageActionName } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { extractToolSend, type ChannelToolSend } from "openclaw/plugin-sdk/tool-send";
import { inspectSlackAccount } from "./account-inspect.js";
import { listSlackAccountIds } from "./accounts.js";
import { normalizeSlackThreadTsCandidate } from "./thread-ts.js";

export function listSlackMessageActions(
  cfg: OpenClawConfig,
  accountId?: string | null,
): ChannelMessageActionName[] {
  const accounts = (
    accountId
      ? [inspectSlackAccount({ cfg, accountId })]
      : listSlackAccountIds(cfg).map((listedAccountId) =>
          inspectSlackAccount({ cfg, accountId: listedAccountId }),
        )
  ).filter(
    (account) =>
      account.enabled &&
      (account.identity === "user"
        ? account.userTokenStatus === "available"
        : account.botTokenStatus === "available"),
  );
  if (accounts.length === 0) {
    return [];
  }

  const gates = accounts.map((account) =>
    createActionGate(account.actions ?? cfg.channels?.slack?.actions),
  );
  const actions: ChannelMessageActionName[] = ["send"];
  for (const [gate, enabledActions] of [
    ["reactions", ["react", "reactions"]],
    ["channels", ["channel-create"]],
    ["messages", ["conversation-open", "read", "edit", "delete", "download-file", "upload-file"]],
    ["pins", ["pin", "unpin", "list-pins"]],
    ["memberInfo", ["member-info"]],
    ["emojiList", ["emoji-list"]],
    ["channelInfo", ["channel-list"]],
  ] as const) {
    if (gates.some((isEnabled) => isEnabled(gate, gate === "channels" ? false : undefined))) {
      actions.push(...enabledActions);
    }
  }
  return actions;
}

export function readSlackActionParent(
  action: "send" | "upload-file",
  args: Record<string, unknown>,
) {
  const threadId = readStringParam(args, "threadId");
  const replyTo = readStringParam(args, "replyTo");
  return action === "send"
    ? (normalizeSlackThreadTsCandidate(replyTo) ?? threadId)
    : (threadId ?? replyTo);
}

export function extractSlackToolSend(args: Record<string, unknown>): ChannelToolSend | null {
  const action = args.action;
  if (
    action !== "sendMessage" &&
    action !== "uploadFile" &&
    action !== "send" &&
    action !== "upload-file"
  ) {
    return null;
  }
  const extracted = extractToolSend(args, action);
  if (!extracted) {
    return null;
  }
  const threadTs =
    action === "send" || action === "upload-file"
      ? normalizeSlackThreadTsCandidate(readSlackActionParent(action, args))
      : (normalizeSlackThreadTsCandidate(readStringParam(args, "threadTs")) ??
        normalizeSlackThreadTsCandidate(extracted.threadId));
  const threadSuppressed =
    extracted.threadSuppressed === true || args.topLevel === true || args.threadTs === null;
  return {
    ...extracted,
    threadId: threadTs ?? extracted.threadId,
    ...(!threadTs && !extracted.threadId && !threadSuppressed ? { threadImplicit: true } : {}),
    ...(threadSuppressed ? { threadSuppressed: true } : {}),
  };
}
