import { randomUUID } from "node:crypto";
import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { hasOutboundReplyContent, type ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import { normalizeLineMessagingTarget } from "./messaging-target.js";

export type LineReplyEvent = {
  accountId: string;
  chatId: string;
  messageId?: string;
  replyToken?: string;
};

const openEvents = new Map<string, LineReplyEvent>();

export function openLineReplyEvent(event: LineReplyEvent): () => void {
  const ref = randomUUID();
  openEvents.set(ref, event);
  return () => void openEvents.delete(ref);
}

export function claimLineReplyToken(event: LineReplyEvent | undefined): string | undefined {
  const replyToken = event?.replyToken;
  delete event?.replyToken;
  return replyToken;
}

export function attachLineReplyEvent(payload: ReplyPayload, answers: LineReplyEvent): ReplyPayload {
  const keyOf = ({ accountId, chatId, messageId }: LineReplyEvent) =>
    JSON.stringify([
      normalizeAccountId(accountId),
      normalizeLineMessagingTarget(chatId),
      messageId,
    ]);
  const key = keyOf(answers);
  const open = [...openEvents].find(([, event]) => event.replyToken && keyOf(event) === key);
  return open
    ? { ...payload, channelData: { ...payload.channelData, lineReplyEvent: open[0] } }
    : payload;
}

export function readLineReplyEvent(payload: ReplyPayload): LineReplyEvent | undefined {
  return openEvents.get(String(payload.channelData?.lineReplyEvent));
}

export function dropEmptyLineReply(payload: ReplyPayload): ReplyPayload | null {
  const { lineReplyEvent, ...channelData } = payload.channelData ?? {};
  return !lineReplyEvent || hasOutboundReplyContent({ ...payload, channelData }) ? payload : null;
}
