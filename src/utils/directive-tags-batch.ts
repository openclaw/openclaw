import { expectDefined } from "@openclaw/normalization-core";
import { truncateCodePoints } from "@openclaw/normalization-core/code-points";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  scanReasoningTags,
  stripReasoningTagsFromMarkdown,
} from "../../packages/markdown-core/src/reasoning-tags-batch.js";
import {
  createTextPartCodeRegionResolver,
  indexTextParts,
  findCodeRegions,
  isInsideCode,
  type CodeRegion,
} from "../shared/text/code-ranges.js";
import { trimTextPreservingCode } from "../shared/text/trim-code-text.js";
import { createInlineReplyTagReader } from "./inline-reply-tags.js";

export type InlineDirectiveParseResult = {
  text: string;
  audioAsVoice: boolean;
  replyToId?: string;
  replyToExplicitId?: string;
  replyToCurrent: boolean;
  hasAudioTag: boolean;
  hasReplyTag: boolean;
};

type InlineDirectiveParseOptions = {
  currentMessageId?: string;
  stripAudioTag?: boolean;
  stripReplyTags?: boolean;
  preserveTrailingWhitespace?: boolean;
  /** Observes each audio directive accepted outside canonical code regions. */
  onAudioDirective?: () => void;
};

// TRANSITIONAL(marker-retirement): inline reply/audio markers are the last text
// adapter for automatic-mode replies. Delete this parser family when the
// messages.visibleReplies default flips to "message_tool" (structured fields own
// delivery intent; persisted transcripts already carry openclawDelivery facts).
const AUDIO_TAG_RE = /\[\[\s*audio_as_voice\s*\]\]/gi;
const DELIVERY_AUDIO_TAG_RE = /\[\[\s*audio_as_voice\s*\]\]/iuy;
const MAX_REPLY_DIRECTIVE_ID_LENGTH = 256;
const UNSAFE_REPLY_DIRECTIVE_CHARS_RE = /[\p{Cc}[\]]/gu;
const NO_INLINE_DIRECTIVES = {
  audioAsVoice: false,
  replyToCurrent: false,
  hasAudioTag: false,
  hasReplyTag: false,
} as const;

// Stripped directives leave this marker so cleanup edits only their own
// neighborhood; authored spacing elsewhere (for example `<pre>` columns) stays.
const REMOVED_DIRECTIVE_MARKER_SEED = "\uE000";

export function replaceOutsideCodeRegions(
  text: string,
  regex: RegExp,
  replacement: (match: string, captures: unknown[], offset: number, source: string) => string,
): string {
  let codeRegions: ReturnType<typeof findCodeRegions> | undefined;
  return text.replace(regex, (...args: unknown[]) => {
    codeRegions ??= text.includes("[[") ? findCodeRegions(text) : [];
    const match = String(args[0]);
    const offset = args.at(-2);
    return typeof offset === "number" && isInsideCode(offset + match.indexOf("[["), codeRegions)
      ? match
      : replacement(match, args.slice(1, -2), Number(offset), text);
  });
}

type TextReplacement = Parameters<typeof replaceOutsideCodeRegions>[2];
type TextReplacer = (text: string, replacement: TextReplacement) => string;

function replaceReplyTagsOutsideCodeRegions(text: string, replacement: TextReplacement): string {
  const readReply = createInlineReplyTagReader(text);
  let codeRegions: ReturnType<typeof findCodeRegions> | undefined;
  let cursor = 0;
  let searchFrom = 0;
  let result = "";
  while (searchFrom < text.length) {
    const marker = text.indexOf("[[", searchFrom);
    if (marker < 0) {
      break;
    }
    const tag = readReply(marker);
    searchFrom = tag ? tag.end : marker + 1;
    if (!tag || isInsideCode(marker, (codeRegions ??= findCodeRegions(text)))) {
      continue;
    }
    result += text.slice(cursor, marker);
    result += replacement(text.slice(marker, tag.end), [tag.id], marker, text);
    cursor = tag.end;
  }
  return result + text.slice(cursor);
}

type NativeTextEdit = { start: number; end: number; text: string };

function applyNativeTextEdits(
  parts: readonly string[],
  edits: NativeTextEdit[],
  separator = "\n",
): string[] {
  const source = indexTextParts(parts, separator);
  const result = [...parts];
  let editIndex = 0;
  for (const span of source.spans) {
    let cursor = span.start;
    let text = "";
    while (editIndex < edits.length) {
      const edit = expectDefined(edits[editIndex], "native text edit");
      if (edit.end <= span.start) {
        editIndex++;
        continue;
      }
      if (edit.start > span.end) {
        break;
      }
      text += source.text.slice(cursor, Math.max(cursor, Math.min(edit.start, span.end)));
      if (edit.start >= span.start) {
        text += edit.text;
      }
      cursor = Math.min(span.end, Math.max(cursor, edit.end));
      if (edit.end <= span.end) {
        editIndex++;
      } else {
        break;
      }
    }
    result[span.index] = text + source.text.slice(cursor, span.end);
  }
  if (!separator) {
    return result;
  }
  // A directive can consume the virtual separator between parts. Keep every
  // native slot/signature, but join its surviving fragments in the starting slot.
  let owner = source.spans[0]?.index;
  editIndex = 0;
  for (let index = 1; index < source.spans.length; index++) {
    const before = expectDefined(source.spans[index - 1], "preceding native part");
    const next = expectDefined(source.spans[index], "following native part");
    while (
      edits[editIndex] &&
      expectDefined(edits[editIndex], "boundary text edit").end <= before.end
    ) {
      editIndex++;
    }
    const edit = edits[editIndex];
    if (owner !== undefined && edit && edit.start <= before.end && edit.end > before.end) {
      result[owner] =
        expectDefined(result[owner], "native edit owner") +
        expectDefined(result[next.index], "native edit continuation");
      result[next.index] = "";
    } else {
      owner = next.index;
    }
  }
  return result;
}

/** Replace one syntax stage with full-message code ownership and native edit positions. */
export function replaceOutsideCodeRegionParts(
  parts: readonly string[],
  regex: RegExp,
  replacement: (
    match: string,
    captures: unknown[],
    offset: number,
    source: string,
    partIndex: number,
  ) => string,
): string[] {
  return replaceTextParts(
    parts,
    (text, replace) => replaceOutsideCodeRegions(text, regex, replace),
    replacement,
  );
}

function replaceTextParts(
  parts: readonly string[],
  replace: TextReplacer,
  replacement: Parameters<typeof replaceOutsideCodeRegionParts>[2],
): string[] {
  const source = indexTextParts(parts);
  const privateRanges = parseAssistantActivityRecapParts(parts).ranges;
  const edits: NativeTextEdit[] = [];
  let part = 0;
  replace(source.text, (match, captures, offset, text) => {
    if (isInsideCode(offset, privateRanges)) {
      return match;
    }
    while (
      source.spans[part + 1] &&
      expectDefined(source.spans[part + 1], "next text part").start <= offset
    ) {
      part++;
    }
    const value = replacement(
      match,
      captures,
      offset,
      text,
      expectDefined(source.spans[part], "directive start part").index,
    );
    if (value !== match) {
      edits.push({ start: offset, end: offset + match.length, text: value });
    }
    return value;
  });
  return edits.length ? applyNativeTextEdits(parts, edits) : [...parts];
}

type DirectiveWhitespaceTailMode = "trim" | "preserve";

function isLineBreak(char: string | undefined): boolean {
  return char === "\n" || char === "\r";
}

function isBlank(char: string | undefined): boolean {
  return char === " " || char === "\t";
}

/**
 * Joins the text around each removed directive without touching other whitespace.
 * Output is built from pieces with incremental tail facts so many directives stay linear.
 */
function closeRemovedDirectiveGaps(text: string, marker: string): string {
  if (!text.includes(marker)) {
    return text;
  }
  const contentEnd = text.trimEnd().length;
  const out: string[] = [];
  // Last non-blank output character; undefined while the output is empty or blank.
  let lastContentChar: string | undefined;
  const push = (piece: string) => {
    out.push(piece);
    for (let i = piece.length - 1; i >= 0; i -= 1) {
      if (!isBlank(piece[i])) {
        lastContentChar = piece[i];
        return;
      }
    }
  };
  // Each trimmed character leaves the output once, so repeated trims stay linear.
  const trimTrailingBlanks = () => {
    while (out.length > 0) {
      const last = out[out.length - 1] ?? "";
      let end = last.length;
      while (end > 0 && isBlank(last[end - 1])) {
        end -= 1;
      }
      if (end > 0) {
        out[out.length - 1] = last.slice(0, end);
        return;
      }
      out.pop();
    }
  };
  // Consecutive line breaks ending the output, counted up to the two a seam may keep.
  const trailingBreaks = () => {
    let breaks = 0;
    for (let p = out.length - 1; p >= 0; p -= 1) {
      const piece = out[p] ?? "";
      for (let i = piece.length - 1; i >= 0; i -= 1) {
        if (piece[i] === "\n") {
          breaks += 1;
          if (breaks >= 2) {
            return breaks;
          }
        } else if (piece[i] !== "\r") {
          return breaks;
        }
      }
    }
    return breaks;
  };
  let cursor = 0;
  for (;;) {
    const markerStart = text.indexOf(marker, cursor);
    if (markerStart < 0) {
      push(text.slice(cursor));
      return out.join("");
    }
    let markerEnd = markerStart + marker.length;
    while (text.startsWith(marker, markerEnd)) {
      markerEnd += marker.length;
    }
    push(text.slice(cursor, markerStart));
    let next = markerEnd;
    while (isBlank(text[next])) {
      next += 1;
    }
    const atLineStart = lastContentChar === undefined || isLineBreak(lastContentChar);
    const atLineEnd = next >= text.length || isLineBreak(text[next]);
    if (atLineStart && atLineEnd) {
      // A directive-only line leaves at most one blank line at its seam.
      trimTrailingBlanks();
      let breaks = trailingBreaks();
      while (isLineBreak(text[next])) {
        const width = text.startsWith("\r\n", next) ? 2 : 1;
        if (breaks < 2) {
          push(text.slice(next, next + width));
          breaks += 1;
        }
        next += width;
      }
    } else if (atLineStart || next >= contentEnd) {
      // Following indentation belongs to the next content, and trailing message
      // whitespace belongs to the caller's tail mode, not to the directive.
      next = markerEnd;
    } else {
      trimTrailingBlanks();
      if (!atLineEnd) {
        push(" ");
      }
    }
    cursor = next;
  }
}

function trimDirectiveMessageBoundaries(
  text: string,
  tailMode: DirectiveWhitespaceTailMode,
  preparedRegions?: readonly CodeRegion[],
): string {
  let regions = preparedRegions;
  // Code regions own their padding, including a leading tab that starts an indented block.
  const inCode = (offset: number) =>
    (regions ??= findCodeRegions(text)).some(
      (region) => region.start <= offset && offset < region.end,
    );
  let start = /^(?:\r?\n)*/u.exec(text)?.[0].length ?? 0;
  if (/^[ \t]\S/u.test(text.slice(start, start + 2)) && !inCode(start)) {
    start += 1;
  }
  let end = text.length;
  if (tailMode === "trim") {
    const contentEnd = text.trimEnd().length;
    // An open code block at the end owns its trailing bytes.
    const codeOwnsTail =
      contentEnd < end &&
      (regions ??= findCodeRegions(text)).some(
        (region) => region.start <= contentEnd && region.end === text.length,
      );
    end = codeOwnsTail ? end : Math.max(contentEnd, start);
  }
  return text.slice(start, end);
}

type StripInlineDirectiveTagsResult = {
  text: string;
  changed: boolean;
};

export function stripInlineDirectiveTagsForDisplay(
  source: string,
  partial = false,
): StripInlineDirectiveTagsResult {
  const text = stripAssistantActivityRecapText(source, partial);
  if (!text) {
    return { text, changed: source !== text };
  }
  const withoutAudio = replaceOutsideCodeRegions(text, AUDIO_TAG_RE, () => "");
  const stripped = replaceReplyTagsOutsideCodeRegions(withoutAudio, () => "");
  return {
    text: stripped,
    changed: stripped !== source,
  };
}

export function sanitizeReplyDirectiveId(rawReplyToId?: string): string | undefined {
  const trimmed = rawReplyToId?.trim();
  if (!trimmed) {
    return undefined;
  }
  const sanitized = trimmed.replace(UNSAFE_REPLY_DIRECTIVE_CHARS_RE, "").trim();
  if (!sanitized) {
    return undefined;
  }
  // UTF-16 length is an upper bound on the number of code points.
  return sanitized.length <= MAX_REPLY_DIRECTIVE_ID_LENGTH
    ? sanitized
    : truncateCodePoints(sanitized, MAX_REPLY_DIRECTIVE_ID_LENGTH);
}

function collectDeliveryDirectiveEdits(
  text: string,
  privateRanges: CodeRegion[] = [],
): NativeTextEdit[] {
  if (!text.includes("[[")) {
    return [];
  }
  // Only malformed prefixes at the absolute message start are control text.
  const readReply = createInlineReplyTagReader(text);
  let codeRegions: ReturnType<typeof findCodeRegions> | undefined;
  const edits: NativeTextEdit[] = [];
  let cursor = 0;
  let searchFrom = 0;
  // A preserved code match still owns its padding; later directives must not consume it.
  let previousMatchEnd = 0;
  while (searchFrom < text.length) {
    const marker = text.indexOf("[[", searchFrom);
    if (marker < 0) {
      break;
    }
    // Inspect padding only at a marker; retrying from every blank line is quadratic.
    let start = marker;
    while (start > previousMatchEnd && /\s/u.test(text.charAt(start - 1))) {
      start -= 1;
    }
    DELIVERY_AUDIO_TAG_RE.lastIndex = marker;
    const audio = DELIVERY_AUDIO_TAG_RE.exec(text);
    const reply = audio ? null : readReply(marker, true);
    if (!audio && !reply) {
      searchFrom = marker + 1;
      continue;
    }
    const complete = Boolean(audio) || reply?.complete;
    searchFrom = audio ? DELIVERY_AUDIO_TAG_RE.lastIndex : expectDefined(reply, "reply tag").end;
    if (complete) {
      while (searchFrom < text.length && /\s/u.test(text.charAt(searchFrom))) {
        searchFrom += 1;
      }
    }
    previousMatchEnd = searchFrom;
    if (
      isInsideCode(marker, privateRanges) ||
      isInsideCode(marker, (codeRegions ??= findCodeRegions(text)))
    ) {
      continue;
    }
    // Padding before the next code block owns its line break and indentation.
    const preserveCodePadding = codeRegions.some(
      (region) => region.block && region.start > marker && region.start <= searchFrom,
    );
    cursor = preserveCodePadding
      ? start + text.slice(start, searchFrom).trimEnd().length
      : searchFrom;
    edits.push({
      start,
      end: cursor,
      text: !preserveCodePadding && complete ? " " : "",
    });
  }
  if (cursor === 0) {
    return [];
  }
  return edits;
}

export function stripInlineDirectivePartsForDelivery(
  sourceParts: readonly string[],
  options?: { preserveTrailingWhitespace?: boolean },
): StripInlineDirectiveTagsResult[] {
  const parts = sourceParts;
  const edits = collectDeliveryDirectiveEdits(
    indexTextParts(parts).text,
    parseAssistantActivityRecapParts(parts).ranges,
  );
  if (!edits.length) {
    return parts.map((text, index) => ({ text, changed: text !== sourceParts[index] }));
  }
  const stripped = applyNativeTextEdits(parts, edits);
  const regions = stripped.length > 1 ? createTextPartCodeRegionResolver(stripped) : undefined;
  return stripped.map((text, index) => ({
    text:
      text === parts[index]
        ? text
        : trimTextPreservingCode(
            text,
            options?.preserveTrailingWhitespace ? "start" : "both",
            regions?.(index),
          ),
    changed: text !== parts[index],
  }));
}

export function stripInlineDirectiveTagsForDelivery(
  text: string,
  options?: { preserveTrailingWhitespace?: boolean },
): StripInlineDirectiveTagsResult {
  const result = expectDefined(
    stripInlineDirectivePartsForDelivery([stripAssistantActivityRecapText(text)], options)[0],
    "single delivery directive part",
  );
  return { ...result, changed: result.text !== text };
}

export function parseInlineDirectives(
  source?: string,
  options: InlineDirectiveParseOptions = {},
): InlineDirectiveParseResult {
  if (!source) {
    return { text: "", ...NO_INLINE_DIRECTIVES };
  }
  const text = stripAssistantActivityRecapText(source);
  if (!text.includes("[[")) {
    return {
      text: trimDirectiveMessageBoundaries(
        text,
        options.preserveTrailingWhitespace ? "preserve" : "trim",
      ),
      ...NO_INLINE_DIRECTIVES,
    };
  }
  return expectDefined(
    parseInlineDirectiveParts([text], options)[0],
    "single inline directive part",
  );
}

export function parseInlineDirectiveParts(
  sourceParts: readonly string[],
  options: InlineDirectiveParseOptions = {},
): InlineDirectiveParseResult[] {
  const parts = sourceParts;
  const {
    currentMessageId,
    stripAudioTag = true,
    stripReplyTags = true,
    preserveTrailingWhitespace = false,
    onAudioDirective,
  } = options;
  const states: Array<{
    audioAsVoice: boolean;
    hasAudioTag: boolean;
    hasReplyTag: boolean;
    sawCurrent: boolean;
    lastExplicitId?: string;
  }> = parts.map(() => ({
    audioAsVoice: false,
    hasAudioTag: false,
    hasReplyTag: false,
    sawCurrent: false,
  }));
  let marker = REMOVED_DIRECTIVE_MARKER_SEED;
  while (parts.some((part) => part.includes(marker))) {
    marker += REMOVED_DIRECTIVE_MARKER_SEED;
  }
  const audioText = replaceOutsideCodeRegionParts(
    parts,
    AUDIO_TAG_RE,
    (match, _captures, _offset, _source, partIndex) => {
      const state = expectDefined(states[partIndex], "audio directive part");
      state.audioAsVoice = state.hasAudioTag = true;
      onAudioDirective?.();
      return stripAudioTag ? marker : match;
    },
  ).map((text) => closeRemovedDirectiveGaps(text, marker));
  const replyText = replaceTextParts(
    audioText,
    replaceReplyTagsOutsideCodeRegions,
    (match, captures, _offset, _source, partIndex) => {
      const state = expectDefined(states[partIndex], "reply directive part");
      const idRaw = typeof captures[0] === "string" ? captures[0] : undefined;
      state.hasReplyTag = true;
      if (idRaw === undefined) {
        state.sawCurrent = true;
      } else {
        const id = sanitizeReplyDirectiveId(idRaw);
        if (id) {
          state.lastExplicitId = id;
        }
      }
      return stripReplyTags ? marker : match;
    },
  );
  const closedText = replyText.map((text) => closeRemovedDirectiveGaps(text, marker));
  const regions = parts.length > 1 ? createTextPartCodeRegionResolver(closedText) : undefined;
  return states.map((state, index) => {
    const text = expectDefined(closedText[index], "parsed native text");
    const normalizedText =
      state.hasAudioTag || state.hasReplyTag || text !== parts[index]
        ? trimDirectiveMessageBoundaries(
            text,
            preserveTrailingWhitespace ? "preserve" : "trim",
            regions?.(index),
          )
        : text;
    if (!state.hasAudioTag && !state.hasReplyTag) {
      return Object.assign({ text: normalizedText }, NO_INLINE_DIRECTIVES);
    }
    return {
      text: normalizedText,
      audioAsVoice: state.audioAsVoice,
      replyToId:
        state.lastExplicitId ??
        (state.sawCurrent ? normalizeOptionalString(currentMessageId) : undefined),
      replyToExplicitId: state.lastExplicitId,
      replyToCurrent: state.sawCurrent,
      hasAudioTag: state.hasAudioTag,
      hasReplyTag: state.hasReplyTag,
    };
  });
}

export const ACTIVITY_RECAP_MAX_CHARS = 450;
export const ACTIVITY_RECAP_OPEN = "<openclaw_activity_recap>";
export const ACTIVITY_RECAP_CLOSE = "</openclaw_activity_recap>";

export function normalizeActivityRecap(value: unknown): string | undefined {
  if (
    typeof value !== "string" ||
    stripReasoningTagsFromMarkdown(value, {
      mode: "strict",
      scope: "all",
      recoverUnclosed: false,
    }) !== value
  ) {
    return undefined;
  }
  const text = value.replace(/\s+/gu, " ").trim();
  return text && text.length <= ACTIVITY_RECAP_MAX_CHARS ? text : undefined;
}

export function parseAssistantActivityRecapParts(
  parts: readonly string[],
  partial = false,
): { parts: string[]; text: string; ranges: CodeRegion[]; activityRecap?: string; pending?: true } {
  if (!parts.some((part) => part.includes("<"))) {
    return { parts: [...parts], text: parts.join(""), ranges: [] };
  }
  const raw = indexTextParts(parts, "");
  const display = indexTextParts(parts);
  const offset = (position: number, end = false) => {
    const span = raw.spans.findLast((candidate) =>
      end ? candidate.start < position : candidate.start <= position,
    );
    return span
      ? display.spans.find((shown) => shown.index === span.index)!.start + position - span.start
      : position;
  };
  let regions: CodeRegion[] | undefined;
  const codeAt = (position: number) =>
    isInsideCode(offset(position), (regions ??= findCodeRegions(display.text)));
  const linePrefix = (position: number) => {
    const start = offset(position);
    const line = display.text.slice(
      Math.max(
        display.text.lastIndexOf("\n", start - 1),
        display.text.lastIndexOf("\r", start - 1),
      ) + 1,
      start,
    );
    return (
      !line.trim() ||
      (line.trimStart().startsWith("[[") && !parseInlineDirectives(line).text.trim())
    );
  };
  const edits: NativeTextEdit[] = [];
  const reasoning = scanReasoningTags(raw.text, !partial).tags;
  let reasoningIndex = 0;
  let reasoningDepth = 0;
  let annotations = 0;
  let pending = false;
  let activityRecap: string | undefined;
  for (let from = 0; from < raw.text.length;) {
    const start = raw.text.indexOf(ACTIVITY_RECAP_OPEN, from);
    if (start < 0) {
      break;
    }
    from = start + ACTIVITY_RECAP_OPEN.length;
    while (reasoning[reasoningIndex] && reasoning[reasoningIndex]!.index < start) {
      const tag = reasoning[reasoningIndex++]!;
      if (
        !tag.isSelfClosing &&
        !codeAt(tag.index) &&
        !edits.some((edit) => tag.index >= edit.start && tag.index < edit.end)
      ) {
        reasoningDepth = Math.max(0, reasoningDepth + (tag.isClose ? -1 : 1));
      }
    }
    if (!linePrefix(start) || codeAt(start) || reasoningDepth) {
      continue;
    }
    annotations++;
    const tags = /<\/?openclaw_activity_recap>/gu;
    tags.lastIndex = from;
    let depth = 1;
    let close = -1;
    for (let tag = tags.exec(raw.text); tag; tag = tags.exec(raw.text)) {
      depth += tag[0] === ACTIVITY_RECAP_OPEN ? 1 : -1;
      if (!depth) {
        close = tag.index;
        break;
      }
    }
    const end = close < 0 ? raw.text.length : close + ACTIVITY_RECAP_CLOSE.length;
    edits.push({ start, end, text: "" });
    if (close < 0) {
      pending = true;
      break;
    }
    const body = raw.text.slice(from, close);
    const after = display.text.slice(offset(end, true)).split(/[\r\n]/u, 1)[0];
    if (!body.includes(ACTIVITY_RECAP_OPEN) && !after?.trim()) {
      activityRecap = normalizeActivityRecap(display.text.slice(offset(from, true), offset(close)));
    }
    from = end;
  }
  if (partial && !edits.some((edit) => edit.end === raw.text.length)) {
    for (
      let length = Math.min(raw.text.length, ACTIVITY_RECAP_OPEN.length - 1);
      length > 0;
      length--
    ) {
      const start = raw.text.length - length;
      if (
        raw.text.endsWith(ACTIVITY_RECAP_OPEN.slice(0, length)) &&
        linePrefix(start) &&
        !codeAt(start)
      ) {
        edits.push({ start, end: raw.text.length, text: "" });
        pending = true;
        break;
      }
    }
  }
  const stripped = edits.length ? applyNativeTextEdits(parts, edits, "") : [...parts];
  return {
    parts: stripped,
    text: stripped.join(""),
    ranges: edits.map((edit) => ({ start: offset(edit.start), end: offset(edit.end, true) })),
    ...(annotations === 1 && activityRecap ? { activityRecap } : {}),
    ...(partial && pending ? { pending: true as const } : {}),
  };
}

export function parseAssistantActivityRecap(text: string, partial = false) {
  const {
    parts: _parts,
    ranges: _ranges,
    ...parsed
  } = parseAssistantActivityRecapParts([text], partial);
  return parsed;
}

export function stripAssistantActivityRecapText(text: string, partial = false): string {
  return text.includes("<") ? parseAssistantActivityRecap(text, partial).text : text;
}
