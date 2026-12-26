import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";

const REACTION_EVENT_ID = /^([1-9]\d*):reaction:[0-9a-f]{32}$/u;

export function buildNextcloudTalkReactionEventId(params: {
  messageId: string;
  roomToken: string;
  actorId: string;
  emoji: string;
  published: string;
}): string {
  const occurrence = JSON.stringify([
    params.roomToken,
    params.actorId,
    params.emoji,
    params.published,
  ]);
  return `${params.messageId}:reaction:${sha256Hex(occurrence).slice(0, 32)}`;
}

export function resolveNextcloudTalkNativeMessageId(messageId: string): string {
  return REACTION_EVENT_ID.exec(messageId)?.[1] ?? messageId;
}
