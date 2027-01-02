import type { MessageMetadata } from "@slack/types";
import type { InboundReplyRecordOptions } from "openclaw/plugin-sdk/channel-inbound";
import type { ReplyToMode } from "openclaw/plugin-sdk/config-contracts";
import type { FinalizedMsgContext, GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import type { ResolvedAgentRoute } from "openclaw/plugin-sdk/routing";
import type { ResolvedSlackAccount } from "../../accounts.js";
import type { SlackSendIdentity } from "../../send.js";
import type { SlackMessageEvent } from "../../types.js";
import type { SlackChannelConfigResolved } from "../channel-config.js";
import type { SlackMonitorContext } from "../context.js";
import type { SlackEventScope } from "../event-scope.js";

export type SlackMessageSourceOptions = {
  source: "message" | "app_mention" | "block_action";
  wasMentioned?: boolean;
  relayIdentity?: SlackSendIdentity;
  senderAuthentication?: "verified" | "asserted";
  eventScope?: SlackEventScope;
};

export type SlackQueuedReplyTarget = {
  messageId: string;
  threadId?: string;
  replyToId?: string;
  promptThreadId?: string | number;
  timestamp?: number;
};

export type PreparedSlackMessage = {
  ctx: SlackMonitorContext;
  account: ResolvedSlackAccount;
  message: SlackMessageEvent;
  relayIdentity?: SlackSendIdentity;
  eventScope?: SlackEventScope;
  turnAdoptionLifecycle?: GetReplyOptions["turnAdoptionLifecycle"] & {
    readQueuedReplyTarget?: () => SlackQueuedReplyTarget | undefined;
  };
  route: ResolvedAgentRoute;
  channelConfig: SlackChannelConfigResolved | null;
  replyTarget: string;
  ctxPayload: FinalizedMsgContext;
  readQueuedThreadStarter?: (
    signal: AbortSignal,
  ) => Promise<{ body: string | null; label: string } | undefined>;
  turn: {
    record: InboundReplyRecordOptions;
  };
  replyToMode: ReplyToMode;
  forcedReplyThreadTs?: string;
  sessionDisplayName?: string;
  slackMessageMetadata?: MessageMetadata;
  isDirectMessage: boolean;
  isRoomish: boolean;
  ackReactionMessageTs?: string;
  ackReactionValue: string;
  ackReactionPromise: Promise<boolean> | null;
};
