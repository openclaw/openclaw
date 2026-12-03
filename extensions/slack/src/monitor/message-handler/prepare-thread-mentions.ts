import { resolveChannelImplicitMentions } from "openclaw/plugin-sdk/channel-ingress-runtime";
import {
  type InboundImplicitMentionKind,
  resolveBotThreadMentionPolicy,
} from "openclaw/plugin-sdk/channel-mention-gating";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { ResolvedSlackAccount } from "../../accounts.js";
import { hasSlackThreadParticipationWithPersistence } from "../../sent-thread-cache.js";
import type { SlackMessageEvent } from "../../types.js";
import type { SlackChannelConfigResolved } from "../channel-config.js";
import type { SlackMonitorContext } from "../context.js";
import { hasAddressedSlackSessionRun } from "../session-run-targets.js";
import type { SlackThreadStarter } from "../thread.js";
import { isSlackThreadAuthorCurrentBot } from "./prepare-thread-context-root.js";

export async function resolveSlackThreadMentionPolicy(params: {
  ctx: Pick<SlackMonitorContext, "app" | "cfg" | "botUserId" | "botId" | "defaultRequireMention">;
  account: Pick<ResolvedSlackAccount, "accountId" | "config">;
  message: SlackMessageEvent;
  conversation: {
    isRoom: boolean;
    isDirectMessage: boolean;
    channelConfig: SlackChannelConfigResolved | null;
  };
  thread: { isThreadReply: boolean; threadTs?: string };
  wasMentioned: boolean;
  teamId?: string;
  getThreadStarter: () => Promise<SlackThreadStarter | null>;
}) {
  const { ctx, account, message, conversation, thread } = params;
  const { isRoom, isDirectMessage, channelConfig } = conversation;
  const implicitMentions = resolveChannelImplicitMentions({
    cfg: ctx.cfg,
    channel: "slack",
    accountId: account.accountId,
  });
  const requireMentionInBotThreads =
    channelConfig?.requireMentionInBotThreads ?? account.config.requireMentionInBotThreads;
  const broadcastRoot = message.subtype === "thread_broadcast" ? message.root : undefined;
  const parentUserId =
    normalizeOptionalString(message.parent_user_id) ?? normalizeOptionalString(broadcastRoot?.user);
  const repliesToBot = parentUserId
    ? parentUserId === ctx.botUserId
    : Boolean(ctx.botId && broadcastRoot?.bot_id === ctx.botId);
  let isBotOwnedThread = false;
  if (isRoom && thread.isThreadReply && requireMentionInBotThreads !== undefined) {
    if (parentUserId || repliesToBot) {
      isBotOwnedThread = repliesToBot;
    } else {
      const starter = await params.getThreadStarter();
      isBotOwnedThread = Boolean(
        starter &&
        starter.ts === thread.threadTs &&
        isSlackThreadAuthorCurrentBot({ identity: ctx, author: starter }),
      );
    }
  }

  const implicitMentionKinds: InboundImplicitMentionKind[] = [];
  if (
    !isDirectMessage &&
    message.thread_ts &&
    !params.wasMentioned &&
    !(isBotOwnedThread && requireMentionInBotThreads)
  ) {
    if (repliesToBot) {
      implicitMentionKinds.push("reply_to_bot");
    }
    if (
      implicitMentions.threadParticipation &&
      !(repliesToBot && implicitMentions.replyToBot) &&
      (hasAddressedSlackSessionRun(ctx, {
        channelId: message.channel,
        threadTs: message.thread_ts,
        eventScope: params.teamId ? { teamId: params.teamId } : undefined,
      }) ||
        (await hasSlackThreadParticipationWithPersistence({
          accountId: account.accountId,
          channelId: message.channel,
          threadTs: message.thread_ts,
          teamId: params.teamId,
        })))
    ) {
      implicitMentionKinds.push("bot_thread_participant");
    }
  }
  return {
    implicitMentions,
    ...resolveBotThreadMentionPolicy({
      isBotOwnedThread,
      requireMentionInBotThreads,
      requireMention: isRoom ? (channelConfig?.requireMention ?? ctx.defaultRequireMention) : false,
      implicitMentionKinds,
    }),
  };
}
