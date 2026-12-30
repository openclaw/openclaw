import type { webhook } from "@line/bot-sdk";

type LineMessageContent = webhook.MessageEvent["message"];
type LineMentionee = webhook.Mentionee;

function getLineMentionees(message: LineMessageContent): LineMentionee[] {
  return message.type === "text" ? (message.mention?.mentionees ?? []) : [];
}

function addressesLineBot(mentionee: LineMentionee): boolean {
  return mentionee.type === "all" || mentionee.isSelf === true;
}

export function isLineBotMentioned(message: LineMessageContent): boolean {
  return getLineMentionees(message).some(addressesLineBot);
}

export function hasAnyLineMention(message: LineMessageContent): boolean {
  return getLineMentionees(message).length > 0;
}

export function resolveLineMentionStrippedText(message: LineMessageContent): string {
  const text = message.type === "text" ? message.text : "";
  const spans = getLineMentionees(message)
    .filter(addressesLineBot)
    .map((mentionee) => ({ start: mentionee.index, end: mentionee.index + mentionee.length }))
    .toSorted((left, right) => left.start - right.start);
  let stripped = "";
  let cursor = 0;
  for (const span of spans) {
    stripped += text.slice(cursor, span.start);
    if (/\S$/u.test(stripped) && /^\S/u.test(text.slice(span.end))) {
      stripped += " ";
    }
    cursor = Math.max(cursor, span.end);
  }
  return `${stripped}${text.slice(cursor)}`.trim();
}
