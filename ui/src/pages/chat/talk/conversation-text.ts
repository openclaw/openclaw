import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";

// Match VOICE_TRANSCRIPT_QUEUE_POLICY.maxEntryChars without loading the queue here.
const MAX_CONVERSATION_ENTRY_CHARS = 8_000;
const CONVERSATION_ENTRY_PREFIX_CHARS = 256;
const CONVERSATION_ENTRY_TRUNCATION_MARKER = "\n…\n";

export function boundRealtimeConversationText(text: string): string {
  if (text.length <= MAX_CONVERSATION_ENTRY_CHARS) {
    return text;
  }
  const markerIndex = text.indexOf(CONVERSATION_ENTRY_TRUNCATION_MARKER);
  const hasBoundedPrefix =
    markerIndex >= CONVERSATION_ENTRY_PREFIX_CHARS - 1 &&
    markerIndex <= CONVERSATION_ENTRY_PREFIX_CHARS;
  const prefixEnd = hasBoundedPrefix ? markerIndex : CONVERSATION_ENTRY_PREFIX_CHARS;
  const prefix = sliceUtf16Safe(text, 0, prefixEnd).replace(/[\uD800-\uDBFF]$/, "");
  const tailChars =
    MAX_CONVERSATION_ENTRY_CHARS - prefix.length - CONVERSATION_ENTRY_TRUNCATION_MARKER.length;
  const tail = sliceUtf16Safe(text, -tailChars);
  return `${prefix}${CONVERSATION_ENTRY_TRUNCATION_MARKER}${tail}`;
}
