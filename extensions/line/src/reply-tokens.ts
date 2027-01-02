import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import { normalizeLineMessagingTarget } from "./messaging-target.js";

export type LineInboundEventRef = {
  accountId: string;
  chatId: string;
  messageId: string | undefined;
};

const REPLY_TOKEN_LIMIT = 500;

const replyTokensByEvent = new Map<string, string>();

function eventKey({ accountId, chatId, messageId }: LineInboundEventRef): string | undefined {
  const chat = normalizeLineMessagingTarget(chatId);
  return chat && messageId
    ? JSON.stringify([normalizeAccountId(accountId), chat, messageId])
    : undefined;
}

export function recordLineReplyToken(event: LineInboundEventRef, replyToken: string): void {
  const key = eventKey(event);
  if (key) {
    replyTokensByEvent.delete(key);
    replyTokensByEvent.set(key, replyToken);
    pruneMapToMaxSize(replyTokensByEvent, REPLY_TOKEN_LIMIT);
  }
}

export function hasLineReplyToken(event: LineInboundEventRef): boolean {
  const key = eventKey(event);
  return key !== undefined && replyTokensByEvent.has(key);
}

export function claimLineReplyToken(event: LineInboundEventRef): string | undefined {
  const key = eventKey(event);
  const replyToken = key && replyTokensByEvent.get(key);
  if (key) {
    replyTokensByEvent.delete(key);
  }
  return replyToken;
}
