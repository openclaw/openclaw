import type { Result } from "@openclaw/normalization-core/result";
import { containsAsciiControlCharacter } from "@openclaw/normalization-core/string-normalization";
import type { HumanMention } from "../../../packages/gateway-protocol/src/index.js";
import { buildMentionRegexes, matchesMentionPatterns } from "../../auto-reply/reply/mentions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sanitizeChatSendMessageInput } from "../chat-input-sanitize.js";

const INVALID_MENTIONS = "Selected mentions no longer match the message. Select the people again.";

function splitsSurrogate(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

/**
 * A message that starts with a selected person and never names the agent is
 * addressed to people. Incidental mentions (including cc) still run the agent.
 * The agent's group-chat mention patterns (identity name, emoji, or
 * configured `mentionPatterns`) decide whether it was named; the selected
 * tokens are excluded so a person whose handle contains the agent's name does
 * not address it.
 */
export function isHumanAddressedChatMessage(params: {
  cfg: OpenClawConfig;
  agentId: string;
  text: string;
  mentions: readonly HumanMention[] | undefined;
}): boolean {
  const mentions = params.mentions ?? [];
  const firstMention = mentions[0];
  if (!firstMention || params.text.slice(0, firstMention.start).trim()) {
    return false;
  }
  let remaining = "";
  let cursor = 0;
  for (const mention of mentions) {
    remaining += params.text.slice(cursor, mention.start);
    cursor = mention.end;
  }
  remaining += params.text.slice(cursor);
  return !matchesMentionPatterns(remaining, buildMentionRegexes(params.cfg, params.agentId));
}

/**
 * Map ordered, non-overlapping `@` spans selected in the raw submitted text onto
 * the trimmed, sanitized message the Gateway stores. Returns undefined when any
 * span no longer names an `@` token at a stable boundary.
 */
export function normalizeChatMentionSpans(
  text: string,
  spans: readonly { start: number; end: number }[],
  sanitizedText: string,
): { start: number; end: number }[] | undefined {
  const leadingSpace = sanitizedText.length - sanitizedText.trimStart().length;
  const trimmed = sanitizedText.trim();
  const normalized: { start: number; end: number }[] = [];
  let previousEnd = 0;
  for (const span of spans) {
    const token = text.slice(span.start, span.end);
    if (
      span.start < previousEnd ||
      span.end > text.length ||
      span.end <= span.start + 1 ||
      token.length > 257 ||
      token[0] !== "@" ||
      !token.slice(1).trim() ||
      containsAsciiControlCharacter(token) ||
      splitsSurrogate(text, span.start) ||
      splitsSurrogate(text, span.end)
    ) {
      return undefined;
    }
    const prefix = sanitizeChatSendMessageInput(text.slice(0, span.start));
    const throughToken = sanitizeChatSendMessageInput(text.slice(0, span.end));
    if (!prefix.ok || !throughToken.ok || !sanitizedText.startsWith(throughToken.message)) {
      // A boundary inside a combining sequence cannot survive NFC as the selected token.
      return undefined;
    }
    const start = prefix.message.length - leadingSpace;
    const end = throughToken.message.length - leadingSpace;
    if (start < 0 || end > trimmed.length || trimmed[start] !== "@") {
      return undefined;
    }
    normalized.push({ start, end });
    previousEnd = span.end;
  }
  return normalized;
}

/** Normalize raw selected spans against the request boundary's sanitized message. */
export function normalizeChatHumanMentions(
  text: string,
  mentions: readonly HumanMention[] | undefined,
  sanitizedText: string,
): Result<HumanMention[] | undefined, string> {
  if (!mentions?.length) {
    return { ok: true, value: undefined };
  }
  const spans = normalizeChatMentionSpans(text, mentions, sanitizedText);
  if (!spans) {
    return { ok: false, error: INVALID_MENTIONS };
  }
  return {
    ok: true,
    value: mentions.map((mention, index) => ({
      profileId: mention.profileId,
      ...spans[index]!,
      ...(mention.access ? { access: mention.access } : {}),
    })),
  };
}
