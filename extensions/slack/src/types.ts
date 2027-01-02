import type {
  AppMentionEvent,
  GenericMessageEvent,
  MessageAttachment,
  ThreadBroadcastMessageEvent,
} from "@slack/types";
import type { ConversationsHistoryResponse } from "@slack/web-api";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { SlackAppContext } from "./agent-context.js";

type SlackFileSource = NonNullable<GenericMessageEvent["files"]>[number];
type SlackFileField = "id" | "mimetype" | "size" | "url_private" | "url_private_download";
export type SlackFile = Partial<Pick<SlackFileSource, SlackFileField>> & {
  name?: Exclude<SlackFileSource["name"], null>;
  subtype?: string;
};

type SlackHistoryMessage = NonNullable<ConversationsHistoryResponse["messages"]>[number];
type SlackHistoryAttachment = NonNullable<SlackHistoryMessage["attachments"]>[number];

export type SlackAttachment = Partial<MessageAttachment | SlackHistoryAttachment> & {
  author_id?: string;
  from_url?: string;
  channel_name?: string;
  channel_id?: string;
  is_msg_unfurl?: boolean;
  is_share?: boolean;
  image_width?: number;
  image_height?: number;
  files?: SlackFile[];
  message_blocks?: unknown[];
};

type SlackMessageBase = Omit<
  Partial<GenericMessageEvent>,
  "type" | "channel" | "channel_type" | "subtype" | "files" | "attachments" | "app_context"
> &
  Pick<GenericMessageEvent, "type" | "channel">;

export const slackBatch = Symbol("slack.batch");

export interface SlackMessageEvent extends SlackMessageBase {
  [slackBatch]?: {
    parts: Pick<SlackMessageEvent, "text" | "attachments">[];
    render?: (parts: Pick<SlackMessageEvent, "text" | "attachments">[]) => string;
  };
  channel_type?: "im" | "mpim" | "channel" | "group";
  subtype?: string;
  root?: Pick<ThreadBroadcastMessageEvent["root"], "user" | "bot_id">;
  username?: string;
  files?: SlackFile[];
  attachments?: SlackAttachment[];
  app_context?: SlackAppContext;
  _ambiguousThreadReply?: boolean;
}

export function parseSlackMessageEvent(value: unknown): SlackMessageEvent | undefined {
  const record = asOptionalRecord(value);
  return record?.type === "message" && typeof record.channel === "string"
    ? { ...record, type: "message", channel: record.channel }
    : undefined;
}

export function requireSlackMessageEvent(value: unknown): SlackMessageEvent {
  const event = parseSlackMessageEvent(value);
  if (!event) {
    throw new TypeError("Invalid persisted Slack message event");
  }
  return event;
}

type SlackAppMentionBase = Omit<
  Partial<AppMentionEvent>,
  "type" | "channel" | "text" | "attachments"
> &
  Pick<AppMentionEvent, "type" | "channel">;

export type SlackAppMentionEvent = SlackAppMentionBase & {
  text?: string;
  parent_user_id?: string;
  channel_type?: NonNullable<SlackMessageEvent["channel_type"]>;
  attachments?: SlackAttachment[];
};
