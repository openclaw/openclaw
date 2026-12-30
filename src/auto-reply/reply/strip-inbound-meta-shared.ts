import { escapeRegExp } from "../../shared/regexp.js";
import { MESSAGE_TOOL_DELIVERY_HINTS } from "./delivery-hints.js";
import { INBOUND_CONTEXT_MARKER } from "./inbound-context-marker.js";

const LEADING_TIMESTAMP_PREFIX_RE = /^\[[A-Za-z]{3} \d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]]*\] */;
const LEADING_TIMESTAMP_PREFIX_PARTIAL_RE =
  /^\[(?:[A-Za-z]{0,3}(?: \d{0,4}(?:-\d{0,2}(?:-\d{0,2}(?: \d{0,2}(?::\d{0,2})?)?)?)?)?)?$/u;
const CHANNEL_CONTEXT_HEADER = `Context: ${INBOUND_CONTEXT_MARKER}`;
const ACTIVE_MEMORY_CONTEXT_HEADER = "Context:";
const ACTIVE_MEMORY_OPEN_TAG = "<active_memory_plugin>";
const ACTIVE_MEMORY_CLOSE_TAG = "</active_memory_plugin>";
// Carry marker for a requester-profile block whose JSON prefix was evicted with the
// bounded stream window. Canonical stripping treats its trailing legacy hint as part
// of the block even though the retained JSON suffix can no longer be parsed alone.
const EVICTED_REQUESTER_PROFILE_HEADER = `Conversation info [stream window]: ${INBOUND_CONTEXT_MARKER}`;
// Historical producer bytes: this companion preceded the marked JSON hint field.
const LEGACY_REQUESTER_PROFILE_HINT =
  'requester_profile is the verified linked requester. For "assign to me", use sessions assign_owner with ownerType="human" and ownerId=requester_profile.id, if available.';
const INBOUND_METADATA_SENTINELS = [INBOUND_CONTEXT_MARKER, ...MESSAGE_TOOL_DELIVERY_HINTS];
const METADATA_TOKENS_RE = new RegExp(INBOUND_METADATA_SENTINELS.map(escapeRegExp).join("|"), "g");

type TextLine = { start: number; end: number; next: number; trimmed: string };
type LineSpan = { start: number; next: number };

function readTextLine(text: string, start: number): TextLine | undefined {
  if (start >= text.length) {
    return undefined;
  }
  const newline = text.indexOf("\n", start);
  const end = newline < 0 ? text.length : newline;
  return { start, end, next: end + 1, trimmed: text.slice(start, end).trim() };
}

function findTextLine(text: string, value: string, from = 0): TextLine | undefined {
  let index = text.indexOf(value, from);
  while (index >= 0) {
    const start = text.lastIndexOf("\n", index - 1) + 1;
    const line = readTextLine(text, start)!;
    if (line.trimmed === value) {
      return line;
    }
    index = text.indexOf(value, line.next);
  }
  return undefined;
}

function skipEmptyLines(
  text: string,
  start: number,
  trimmed = true,
  terminatedOnly = false,
): number {
  let next = start;
  let line = readTextLine(text, next);
  while (line && (trimmed ? line.trimmed === "" : line.start === line.end)) {
    if (terminatedOnly && line.end >= text.length) {
      // An unterminated blank line can still gain content; keep it mutable.
      break;
    }
    next = line.next;
    line = readTextLine(text, next);
  }
  return next;
}

function isInboundContextHeaderLine(line: string): boolean {
  return line.length > INBOUND_CONTEXT_MARKER.length && line.endsWith(INBOUND_CONTEXT_MARKER);
}

function isMessageToolDeliveryHintLine(line: string): boolean {
  return MESSAGE_TOOL_DELIVERY_HINTS.some((hint) => hint === line);
}

function hasInboundMetadataSentinel(text: string): boolean {
  return (
    text.includes(INBOUND_CONTEXT_MARKER) ||
    MESSAGE_TOOL_DELIVERY_HINTS.some((hint) => text.includes(hint)) ||
    // Bare Context: is a sentinel only as a complete line.
    (text.includes(ACTIVE_MEMORY_CONTEXT_HEADER) && /^[ \t]*Context:[ \t]*$/m.test(text))
  );
}

function hasPotentialLeadingTimestamp(text: string): boolean {
  if (!text.startsWith("[")) {
    return false;
  }
  const fixedPrefix = text.slice(0, 21);
  const fixedPrefixValid =
    fixedPrefix.length === 21
      ? LEADING_TIMESTAMP_PREFIX_RE.test(`${fixedPrefix}]`)
      : LEADING_TIMESTAMP_PREFIX_PARTIAL_RE.test(fixedPrefix);
  if (!fixedPrefixValid) {
    return false;
  }
  const close = text.indexOf("]");
  return close < 0 || LEADING_TIMESTAMP_PREFIX_RE.test(text.slice(0, close + 1));
}

function trimInboundStreamBoundary(text: string): string {
  let start = 0;
  while (start < text.length) {
    if (text[start] === "\n") {
      start += 1;
    } else if (text[start] === "\r" && text[start + 1] === "\n") {
      start += 2;
    } else {
      break;
    }
  }
  let end = text.length;
  while (end > start) {
    if (text[end - 1] === "\n") {
      end -= 1;
      if (text[end - 1] === "\r") {
        end -= 1;
      }
    } else {
      break;
    }
  }
  return start === 0 && end === text.length ? text : text.slice(start, end);
}

export {
  ACTIVE_MEMORY_CLOSE_TAG,
  ACTIVE_MEMORY_CONTEXT_HEADER,
  ACTIVE_MEMORY_OPEN_TAG,
  CHANNEL_CONTEXT_HEADER,
  EVICTED_REQUESTER_PROFILE_HEADER,
  INBOUND_CONTEXT_MARKER,
  INBOUND_METADATA_SENTINELS,
  LEADING_TIMESTAMP_PREFIX_RE,
  LEGACY_REQUESTER_PROFILE_HINT,
  METADATA_TOKENS_RE,
  findTextLine,
  hasInboundMetadataSentinel,
  hasPotentialLeadingTimestamp,
  isInboundContextHeaderLine,
  isMessageToolDeliveryHintLine,
  readTextLine,
  skipEmptyLines,
  trimInboundStreamBoundary,
};
export type { LineSpan, TextLine };
