import { safeParseJsonRecord } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  ACTIVE_MEMORY_CLOSE_TAG,
  ACTIVE_MEMORY_CONTEXT_HEADER,
  ACTIVE_MEMORY_OPEN_TAG,
  CHANNEL_CONTEXT_HEADER,
  EVICTED_REQUESTER_PROFILE_HEADER,
  INBOUND_CONTEXT_MARKER,
  LEADING_TIMESTAMP_PREFIX_RE,
  LEGACY_REQUESTER_PROFILE_HINT,
  METADATA_TOKENS_RE,
  findTextLine,
  hasInboundMetadataSentinel,
  isInboundContextHeaderLine,
  isMessageToolDeliveryHintLine,
  readTextLine,
  skipEmptyLines,
  type LineSpan,
  type TextLine,
} from "./strip-inbound-meta-shared.js";

export function metadataBlockEnd(text: string, header: TextLine): number {
  let line = readTextLine(text, header.next);
  if (line?.trimmed === "```json") {
    const close = findTextLine(text, "```", line.next);
    if (!close) {
      return text.length + 1;
    }
    const hint = readTextLine(text, skipEmptyLines(text, close.next));
    const separator = hint && readTextLine(text, hint.next);
    const requesterProfileHeader =
      header.trimmed === `Conversation info: ${INBOUND_CONTEXT_MARKER}` ||
      header.trimmed === EVICTED_REQUESTER_PROFILE_HEADER;
    if (
      requesterProfileHeader &&
      hint &&
      hint.start > close.next &&
      text.slice(hint.start, hint.end).replace(/\r$/u, "") === LEGACY_REQUESTER_PROFILE_HINT &&
      (!separator || separator.trimmed === "")
    ) {
      const metadata = safeParseJsonRecord(text.slice(line.next, close.start));
      if (
        header.trimmed === EVICTED_REQUESTER_PROFILE_HEADER ||
        (metadata &&
          isRecord(metadata.requester_profile) &&
          !("requester_profile_hint" in metadata))
      ) {
        // The old companion belongs to this block, not to later quoted user text.
        return skipEmptyLines(text, hint.next);
      }
    }
    return close.next;
  }
  // Generated prose context ends at the next blank separator, including its blanks.
  while (line && line.trimmed !== "") {
    line = readTextLine(text, line.next);
  }
  return skipEmptyLines(text, line?.start ?? text.length + 1);
}

function removeLineSpans(text: string, spans: LineSpan[]): string {
  if (spans.length === 0) {
    return text;
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    // A removed final line also owns the preceding separator, like split/filter/join.
    const start = span.next > text.length && span.start > 0 ? span.start - 1 : span.start;
    parts.push(text.slice(cursor, Math.max(cursor, start)));
    cursor = span.next;
  }
  parts.push(text.slice(cursor));
  return parts.join("");
}

function stripActiveMemoryPromptPrefixBlocks(text: string): string {
  if (!text.includes(ACTIVE_MEMORY_OPEN_TAG)) {
    return text;
  }
  const spans: LineSpan[] = [];
  let header = findTextLine(text, ACTIVE_MEMORY_CONTEXT_HEADER);
  while (header) {
    const open = readTextLine(text, header.next);
    let next = header.next;
    if (open?.trimmed === ACTIVE_MEMORY_OPEN_TAG) {
      const close = findTextLine(text, ACTIVE_MEMORY_CLOSE_TAG, open.next);
      // The search covered the whole tail, so no later block can close either.
      if (!close) {
        break;
      }
      next = skipEmptyLines(text, close.next);
      spans.push({ start: header.start, next });
    }
    header = findTextLine(text, ACTIVE_MEMORY_CONTEXT_HEADER, next);
  }
  return removeLineSpans(text, spans);
}

export function stripTrailingLineBreaks(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "\n") {
    end -= text[end - 2] === "\r" ? 2 : 1;
  }
  return text.slice(0, Math.max(0, end));
}

function stripTrailingContextBlockSuffix(text: string): string {
  const header = findTextLine(text, CHANNEL_CONTEXT_HEADER);
  if (!header) {
    return text;
  }
  let end = header.start;
  while (end > 0) {
    const previous = end === 1 ? 0 : text.lastIndexOf("\n", end - 2) + 1;
    if (text.slice(previous, end - 1).trim() !== "") {
      break;
    }
    end = previous;
  }
  return text.slice(0, Math.max(0, end - 1));
}

/** Strips all injected inbound metadata blocks from user-visible text. */
export function stripInboundMetadata(text: string): string {
  const withoutTimestamp = text.replace(LEADING_TIMESTAMP_PREFIX_RE, "");
  if (!hasInboundMetadataSentinel(withoutTimestamp)) {
    return withoutTimestamp;
  }
  // Active-memory removal precedes fence parsing, including blocks inside metadata JSON.
  const source = stripActiveMemoryPromptPrefixBlocks(withoutTimestamp);
  const spans: LineSpan[] = [];
  const tokens = new RegExp(METADATA_TOKENS_RE);
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(source))) {
    const start = source.lastIndexOf("\n", match.index - 1) + 1;
    const line = readTextLine(source, start)!;
    tokens.lastIndex = line.next;
    if (line.trimmed === CHANNEL_CONTEXT_HEADER) {
      spans.push({ start, next: source.length + 1 });
      break;
    }
    if (isInboundContextHeaderLine(line.trimmed)) {
      tokens.lastIndex = metadataBlockEnd(source, line);
      spans.push({ start, next: tokens.lastIndex });
    } else if (isMessageToolDeliveryHintLine(line.trimmed)) {
      spans.push({ start, next: line.next });
    }
  }
  const stripped = removeLineSpans(source, spans).replace(/^(?:\r?\n)+/u, "");
  return stripTrailingLineBreaks(stripped).replace(LEADING_TIMESTAMP_PREFIX_RE, "");
}

/** Returns the leading metadata boundary without rewriting any later content. */
function readLeadingInboundMetadataEnd(text: string): number {
  let start = skipEmptyLines(text, 0, false);
  let line = readTextLine(text, start);
  const strippedDeliveryHint = Boolean(line && isMessageToolDeliveryHintLine(line.trimmed));
  while (line && isMessageToolDeliveryHintLine(line.trimmed)) {
    start = skipEmptyLines(text, line.next, false);
    line = readTextLine(text, start);
  }
  if (!line) {
    return text.length;
  }
  if (!isInboundContextHeaderLine(line.trimmed)) {
    return strippedDeliveryHint ? Math.min(start, text.length) : 0;
  }
  while (line && isInboundContextHeaderLine(line.trimmed)) {
    start = skipEmptyLines(text, metadataBlockEnd(text, line));
    line = readTextLine(text, start);
  }
  return Math.min(start, text.length);
}

/** Strips only leading inbound metadata blocks while preserving later user text. */
export function stripLeadingInboundMetadata(text: string): string {
  if (!hasInboundMetadataSentinel(text)) {
    return text;
  }
  const source = stripActiveMemoryPromptPrefixBlocks(text);
  return stripTrailingContextBlockSuffix(source.slice(readLeadingInboundMetadataEnd(source)));
}

function parseInboundMetaBlock(text: string, label: string): Record<string, unknown> | null {
  const header = findTextLine(text, `${label} ${INBOUND_CONTEXT_MARKER}`);
  const open = header && readTextLine(text, header.next);
  if (open?.trimmed !== "```json") {
    return null;
  }
  const close = findTextLine(text, "```", open.next);
  return close ? (safeParseJsonRecord(text.slice(open.next, close.start).trim()) ?? null) : null;
}

function firstNonEmptyString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      // Only selected label strings escape the parser; do not recursively clone metadata.
      return value.trim().replaceAll("`\u200b``", "```");
    }
  }
  return null;
}

export function extractInboundSenderLabel(text: string): string | null {
  if (!text.includes(INBOUND_CONTEXT_MARKER)) {
    return null;
  }
  const sender = parseInboundMetaBlock(text, "Sender:");
  const label = firstNonEmptyString(
    sender?.label,
    sender?.name,
    sender?.username,
    sender?.e164,
    sender?.id,
  );
  if (label) {
    return label;
  }
  const conversationSender = parseInboundMetaBlock(text, "Conversation info:")?.sender;
  return isRecord(conversationSender)
    ? firstNonEmptyString(
        conversationSender.name,
        conversationSender.username,
        conversationSender.e164,
        conversationSender.id,
      )
    : firstNonEmptyString(conversationSender);
}
