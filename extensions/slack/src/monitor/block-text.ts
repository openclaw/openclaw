import {
  asOptionalRecord,
  normalizeOptionalString,
  readNonBlankString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { renderSlackBlockFallbackText } from "../blocks-fallback.js";

type SlackBlocksText = {
  text: string;
  hasRichText: boolean;
  hasNativeData: boolean;
};

type SlackMessageTextAttachment = {
  blocks?: unknown[];
  app_unfurl_url?: string;
  is_app_unfurl?: boolean;
  is_msg_unfurl?: boolean;
};

type SlackMessageTextSource = {
  text?: string;
  blocks?: unknown[];
  attachments?: SlackMessageTextAttachment[];
};

export function formatSlackForwardedMessage(text: string, authorName?: string): string {
  const author = normalizeOptionalString(authorName);
  const heading = author ? `[Forwarded message from ${author}]` : "[Forwarded message]";
  return `${heading}\n${text}`;
}

export function hasSlackTableBlock(blocks: unknown[] | undefined): boolean {
  return blocks?.some((block) => asOptionalRecord(block)?.type === "table") ?? false;
}

export function hasSlackMessageTableBlock(message: SlackMessageTextSource): boolean {
  return (
    hasSlackTableBlock(message.blocks) ||
    message.attachments?.some(
      (attachment) => !isSlackUnfurlAttachment(attachment) && hasSlackTableBlock(attachment.blocks),
    ) === true
  );
}

export function isSlackUnfurlAttachment(attachment: SlackMessageTextAttachment): boolean {
  return (
    attachment.is_msg_unfurl === true ||
    attachment.is_app_unfurl === true ||
    (typeof attachment.app_unfurl_url === "string" && attachment.app_unfurl_url.trim().length > 0)
  );
}

export function resolveSlackBlocksText(blocks: unknown[] | undefined): SlackBlocksText | undefined {
  if (!blocks?.length) {
    return undefined;
  }
  const parts: string[] = [];
  let hasRichText = false;
  let hasNativeData = false;
  for (const block of blocks) {
    const blockType = asOptionalRecord(block)?.type;
    hasRichText ||= blockType === "rich_text";
    hasNativeData ||=
      blockType === "data_visualization" || blockType === "data_table" || blockType === "table";
    const text = renderSlackBlockFallbackText(block, {
      nativeDataFormat: "plain",
      nativeReferenceFormat: "plain",
    });
    if (text) {
      parts.push(text);
    }
  }
  return parts.length > 0 ? { text: parts.join("\n"), hasRichText, hasNativeData } : undefined;
}

function appendDistinctSlackText(base: string | undefined, addition: string): string {
  if (!base) {
    return addition;
  }
  const comparableBase = `\n${base.replace(/\r\n?/g, "\n")}\n`;
  const comparableAddition = `\n${addition.replace(/\r\n?/g, "\n")}\n`;
  if (comparableBase.includes(comparableAddition)) {
    return base;
  }
  return `${base}\n${addition}`;
}

function resolveSlackAttachmentTableTexts(
  attachments: SlackMessageTextSource["attachments"],
): string[] {
  const seen = new Set<string>();
  const texts: string[] = [];
  for (const attachment of attachments ?? []) {
    if (isSlackUnfurlAttachment(attachment)) {
      continue;
    }
    for (const block of attachment.blocks ?? []) {
      if (asOptionalRecord(block)?.type !== "table") {
        continue;
      }
      const text = renderSlackBlockFallbackText(block, { nativeDataFormat: "plain" });
      if (!text || seen.has(text)) {
        continue;
      }
      seen.add(text);
      texts.push(text);
    }
  }
  return texts;
}

export function resolveSlackMessageText(
  message: SlackMessageTextSource,
  options: { preserveMessageTextWhitespace?: boolean } = {},
): string | undefined {
  const messageText = options.preserveMessageTextWhitespace
    ? readNonBlankString(message.text)
    : normalizeOptionalString(message.text);
  let resolved = chooseSlackPrimaryText({
    messageText,
    blocksText: resolveSlackBlocksText(message.blocks),
    hasList: hasSlackListBlock(message.blocks),
  });
  for (const tableText of resolveSlackAttachmentTableTexts(message.attachments)) {
    resolved = appendDistinctSlackText(resolved, tableText);
  }
  return resolved;
}

function hasSlackListBlock(blocks: unknown[] | undefined): boolean {
  return (
    blocks?.some((block) => {
      const record = asOptionalRecord(block);
      return (
        record?.type === "rich_text" &&
        Array.isArray(record.elements) &&
        record.elements.some((element) => asOptionalRecord(element)?.type === "rich_text_list")
      );
    }) ?? false
  );
}

function readSlackWords(text: string): string[] {
  return text
    .replace(/<([@#!][^|>\n]*)\|[^>\n]*>/gu, "<$1>")
    .replace(/<(?![@#!])(?:[^|>\n]*\|)?([^>\n]*)>/gu, "$1")
    .replace(/[*_~`]/gu, "")
    .split(/\s+/u)
    .filter(Boolean);
}

function containsWordsInOrder(text: string, expected: string): boolean {
  const words = readSlackWords(text);
  let cursor = 0;
  return readSlackWords(expected).every((word) => {
    const found = words.indexOf(word, cursor);
    cursor = found + 1;
    return found >= 0;
  });
}

const EMOJI_RE =
  /:[a-z0-9_+'-]+:(?::skin-tone-\d:)?|\p{Regional_Indicator}{2}|\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F|\u200D\p{Extended_Pictographic})*/giu;

function keepsSlackBlocksDetail(messageText: string, blocksText: string): boolean {
  const message = messageText.replace(EMOJI_RE, " :emoji: ");
  const expected = blocksText
    .replace(EMOJI_RE, " :emoji: ")
    .replace(/<(?:mailto:|http:\/\/)?([^|>\n]+)\|([*_~]*)\1([*_~]*)>/gu, "$2$1$3");
  const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;
  return (
    containsWordsInOrder(message, expected) &&
    [...expected.matchAll(/<[^>\n]+/gu)].every(([token]) => message.includes(token)) &&
    [/[*_~`]/gu, /\n/gu, /\s/gu].every(
      (pattern) => count(message, pattern) >= count(expected, pattern),
    )
  );
}

function chooseSlackPrimaryText(params: {
  messageText: string | undefined;
  blocksText: SlackBlocksText | undefined;
  hasList: boolean;
}): string | undefined {
  const { messageText, blocksText } = params;
  if (!blocksText) {
    return messageText;
  }
  if (!messageText) {
    return blocksText.text;
  }
  if (blocksText.hasNativeData) {
    const comparableMessageText = messageText.replace(/\s+/g, " ").trim();
    const comparableBlocksText = blocksText.text.replace(/\s+/g, " ").trim();
    if (comparableMessageText.includes(comparableBlocksText)) {
      return messageText;
    }
    return comparableBlocksText.startsWith(comparableMessageText)
      ? blocksText.text
      : `${messageText}\n${blocksText.text}`;
  }
  if (params.hasList && keepsSlackBlocksDetail(messageText, blocksText.text)) {
    return messageText;
  }
  const preview = messageText.trim();
  return blocksText.text.length > preview.length &&
    (blocksText.hasRichText || blocksText.text.startsWith(preview))
    ? blocksText.text
    : messageText;
}
