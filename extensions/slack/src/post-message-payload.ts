import type { MessageMetadata } from "@slack/types";
import type { Block, ChatPostMessageArguments, KnownBlock } from "@slack/web-api";

export type SlackUnfurlOptions = {
  unfurlLinks?: boolean;
  unfurlMedia?: boolean;
};

export type SlackBasePostMessagePayload = (
  | {
      thread_ts: string;
      reply_broadcast: true;
    }
  | {
      thread_ts?: string;
      reply_broadcast?: never;
    }
) & {
  channel: string;
  text: string;
  blocks?: (Block | KnownBlock)[];
  metadata?: MessageMetadata;
  mrkdwn?: boolean;
  unfurl_links?: boolean;
  unfurl_media?: boolean;
};

export type SlackPostMessagePayload = ChatPostMessageArguments & SlackBasePostMessagePayload;
