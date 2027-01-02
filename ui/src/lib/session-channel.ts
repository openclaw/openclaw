import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import type { GatewaySessionRow } from "../api/types.ts";
import { formatSessionChannelLabel } from "./session-display.ts";

export type SessionChannelPresentation = {
  channel: string;
  channelLabel: string;
  kind?: "direct" | "group" | "channel" | "thread" | "topic";
  topicId?: string;
  conversation?: string;
  address?: string;
  account?: string;
};

export type SessionChannelRow = Pick<
  GatewaySessionRow,
  | "key"
  | "channel"
  | "chatType"
  | "origin"
  | "accountId"
  | "subject"
  | "groupChannel"
  | "space"
  | "deliveryContext"
>;

// The lazy hovercard needs the exact row behind this projection, not the last row
// seen for its key. Keep raw metadata off the serializable sidebar presentation.
const channelRows = new WeakMap<SessionChannelPresentation, SessionChannelRow>();

export function sessionChannelRow(source: SessionChannelPresentation) {
  return channelRows.get(source);
}

export function resolveSessionChannelPresentation(
  row: SessionChannelRow,
  channelId: string | undefined,
): SessionChannelPresentation | undefined {
  const channel = normalizeOptionalLowercaseString(channelId);
  if (!channel) {
    return undefined;
  }
  const source = { channel, channelLabel: formatSessionChannelLabel(channel) };
  channelRows.set(source, row);
  return source;
}
