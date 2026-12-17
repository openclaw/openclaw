import type { HumanMention } from "./chat-types.ts";
import { readHumanMentions } from "./human-mentions.ts";

export type HumanMentionTransfer = { text: string; mentions: readonly HumanMention[] };

export function parseHumanMentionTransfer(
  text: string,
  raw: string,
): HumanMentionTransfer | undefined {
  if (!text || !raw) {
    return undefined;
  }
  try {
    const mentions = readHumanMentions(text, JSON.parse(raw));
    return mentions ? { text, mentions } : undefined;
  } catch {
    return undefined;
  }
}
