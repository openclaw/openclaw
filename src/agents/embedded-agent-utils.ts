import { readAssistantThinkingAppend } from "@openclaw/ai/internal/shared";
import { createInlineCodeState } from "../../packages/markdown-core/src/code-spans.js";
import { stripContinuationSignal } from "../auto-reply/continuation/signal.js";
import { splitTrailingDirective } from "../auto-reply/reply/streaming-directives.js";
import type { AssistantHistoryMessage, ThinkingContent } from "../llm/types.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";
import {
  isAssistantTextContentBlockType,
  normalizeAssistantPhase,
  parseAssistantTextSignature,
  type AssistantPhase,
} from "../shared/chat-message-content.js";
import { assistantVisibleTextFilters } from "../shared/text/assistant-visible-text.js";
import { findNativeToolMarkerTextBlocks } from "../shared/text/native-tool-marker.js";
import {
  applyTextFilters,
  createTextProjection,
  trimTextFilter,
  trimTextPreservingCode,
  type TextFilter,
} from "../shared/text/text-projection.js";
import {
  sanitizeUserFacingText,
  userFacingTextFilters,
} from "./embedded-agent-helpers/sanitize-user-facing-text.js";
import { renderUserFacingText } from "./embedded-agent-helpers/user-facing-text.js";
import type { AgentMessage } from "./runtime/index.js";

export { stripDowngradedToolCallText } from "../shared/text/downgraded-tool-call-text.js";

export function isAssistantMessage(msg: AgentMessage | undefined): msg is AssistantHistoryMessage {
  return msg?.role === "assistant";
}

function sanitizeAssistantText(
  text: string,
  phase?: AssistantPhase,
  streaming = false,
  options?: { preserveTrailingWhitespace?: boolean },
): string {
  return applyTextFilters(
    text,
    assistantVisibleTextFilters(
      phase === "final_answer" ? "final-answer-delivery" : "delivery",
      streaming,
      options,
    ),
  );
}

function stripContinuationDisplayMarker(text: string): string {
  const stripped = stripContinuationSignal(text);
  if (stripped.signal) {
    return stripped.text;
  }
  const trailing = splitTrailingDirective(text);
  return /^\s*(?:\[\[\s*)?CONT/iu.test(trailing.tail) ? trailing.text : text;
}

function sanitizeAssistantDisplayText(text: string, phase?: AssistantPhase): string {
  return stripContinuationDisplayMarker(sanitizeAssistantText(text, phase));
}

export function sanitizeAssistantVisibleStreamText(
  text: string,
  phase?: AssistantPhase,
  options?: { preserveTrailingWhitespace?: boolean },
): string {
  return sanitizeUserFacingText(sanitizeAssistantText(text, phase, true, options), {
    errorContext: false,
    streaming: true,
  });
}

export function createAssistantVisibleStreamText(
  phase?: AssistantPhase,
  options?: { preserveTrailingWhitespace?: boolean },
) {
  return createTextProjection([
    ...assistantVisibleTextFilters(
      phase === "final_answer" ? "final-answer-delivery" : "delivery",
      true,
      options,
    ),
    ...userFacingTextFilters(false, true),
    trimTextFilter(options?.preserveTrailingWhitespace ? "start" : "both", {
      preserveCodeIndentation: true,
    }),
  ]);
}

export function createAssistantCommentaryProjection(
  earlierParts: readonly string[] = [],
  breaks: readonly number[] = [],
) {
  const join = (parts: readonly string[]) =>
    parts
      .map((part) => trimTextPreservingCode(part))
      .filter(Boolean)
      .join("\n");
  const prepend = (prefix: string): TextFilter[] =>
    prefix
      ? [
          {
            transform: (tail) => (tail ? `${prefix}\n${tail}` : prefix),
            create() {
              let hadTail = false;
              return ({ text, delta }) => {
                const append = !hadTail && text && delta !== null ? `\n${delta}` : delta;
                hadTail = Boolean(text);
                return { text: text ? `${prefix}\n${text}` : prefix, delta: append };
              };
            },
          },
        ]
      : [];
  let start = 0;
  const visiblePrefix: string[] = [];
  for (const end of breaks) {
    visiblePrefix.push(sanitizeAssistantText(join(earlierParts.slice(start, end)), "commentary"));
    start = end;
  }
  return createTextProjection([
    trimTextFilter("both", { preserveCodeIndentation: true }),
    ...prepend(join(earlierParts.slice(start))),
    ...assistantVisibleTextFilters("delivery"),
    ...prepend(visiblePrefix.filter(Boolean).join("\n")),
    ...userFacingTextFilters(),
  ]);
}

function finalizeAssistantExtraction(errorContext: boolean, extracted: string): string {
  return errorContext
    ? renderUserFacingText(extracted, { errorContext: true })
    : sanitizeUserFacingText(extracted);
}

export type AssistantTextSource = {
  content?: unknown;
  stopReason?: unknown;
  phase?: unknown;
};

function prepareEmbeddedAssistantTextForPhase(
  msg: AssistantTextSource,
  requestedPhase: AssistantPhase,
  prepareText?: Parameters<typeof prepareAssistantVisibleText>[1],
): () => string {
  // Replacement callbacks own their text; source snapshots project inside their callback.
  const nativeToolMarkerBlocks =
    requestedPhase === "final_answer" && !prepareText
      ? findNativeToolMarkerTextBlocks(msg)
      : undefined;
  const prepareRender = (selectedPhase: AssistantPhase | undefined, renderText: () => string) => {
    const errorContext = msg.stopReason === "error";
    return () => {
      const extracted = finalizeAssistantExtraction(errorContext, renderText());
      return selectedPhase === "final_answer" && !extracted.trim() ? "" : extracted;
    };
  };
  const messagePhase = normalizeAssistantPhase(msg.phase);
  if (typeof msg.content === "string") {
    const selectedPhase =
      requestedPhase === "final_answer" && messagePhase !== "final_answer"
        ? undefined
        : requestedPhase;
    if (messagePhase !== selectedPhase) {
      return () => "";
    }
    const preparedText = prepareText ? prepareText(msg.content, true, messagePhase) : msg.content;
    return prepareRender(selectedPhase, () =>
      sanitizeAssistantDisplayText(preparedText, messagePhase),
    );
  }
  if (!Array.isArray(msg.content)) {
    return () => "";
  }

  let hasExplicitPhasedTextBlocks = false;
  let hasFinalAnswerText = false;
  for (const block of msg.content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const record = block as { type?: unknown; text?: unknown; textSignature?: unknown };
    if (!isAssistantTextContentBlockType(record.type)) {
      continue;
    }
    const phase = parseAssistantTextSignature(record)?.phase;
    hasExplicitPhasedTextBlocks ||= Boolean(phase);
    hasFinalAnswerText ||= phase === "final_answer" && typeof record.text === "string";
    if (hasExplicitPhasedTextBlocks && (requestedPhase === "commentary" || hasFinalAnswerText)) {
      break;
    }
  }
  // An empty final text block still owns the answer; only absence allows unphased fallback.
  const selectedPhase =
    requestedPhase === "final_answer" &&
    !hasFinalAnswerText &&
    (hasExplicitPhasedTextBlocks || messagePhase !== "final_answer")
      ? undefined
      : requestedPhase;
  const parts: { text: string; phase?: AssistantPhase; contentIndex: number }[] = [];
  for (const [contentIndex, block] of msg.content.entries()) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const record = block as { type?: unknown; text?: unknown; textSignature?: unknown };
    if (!isAssistantTextContentBlockType(record.type) || typeof record.text !== "string") {
      continue;
    }
    const signature = parseAssistantTextSignature(record);
    const resolvedPhase =
      signature?.phase ?? (hasExplicitPhasedTextBlocks ? undefined : messagePhase);
    if (resolvedPhase !== selectedPhase) {
      continue;
    }
    const sanitizerPhase =
      resolvedPhase ??
      (requestedPhase === "final_answer" && signature?.id ? "final_answer" : undefined);
    parts.push({ text: record.text, phase: sanitizerPhase, contentIndex });
  }
  if (prepareText) {
    for (const [index, part] of parts.entries()) {
      part.text = prepareText(part.text, index === parts.length - 1, part.phase, part.contentIndex);
    }
  }
  // Adjacent blocks in the same phase share markup state; a phase boundary stays explicit.
  const groupedParts: { text: string; phase?: AssistantPhase; contentIndex: number }[] = [];
  for (const part of parts) {
    // A marker ending an earlier item would sit mid-group after joining; strip it per item.
    const text = trimTextPreservingCode(stripContinuationDisplayMarker(part.text));
    const previous = groupedParts.at(-1);
    if (
      previous &&
      previous.phase === part.phase &&
      previous.contentIndex + 1 === part.contentIndex
    ) {
      previous.contentIndex = part.contentIndex;
      if (text) {
        previous.text += `\n${text}`;
      }
    } else if (text) {
      groupedParts.push({ text, phase: part.phase, contentIndex: part.contentIndex });
    }
  }
  return prepareRender(selectedPhase, () =>
    groupedParts
      .map(({ text, phase, contentIndex }) =>
        nativeToolMarkerBlocks?.has(contentIndex) ? "" : sanitizeAssistantDisplayText(text, phase),
      )
      .filter((text) => text.trim())
      .join("\n")
      .trimEnd(),
  );
}

/** Prepare selected source parts now; render their visible text only when requested. */
export function prepareAssistantVisibleText(
  msg: AssistantTextSource,
  prepareText?: (
    text: string,
    final: boolean,
    phase?: AssistantPhase,
    contentIndex?: number,
  ) => string,
): () => string {
  return prepareEmbeddedAssistantTextForPhase(msg, "final_answer", prepareText);
}

/** Extract text intended for users, preferring explicit final-answer phase blocks. */
export function extractAssistantVisibleText(
  msg: AssistantTextSource,
  prepareText?: Parameters<typeof prepareAssistantVisibleText>[1],
): string {
  return prepareAssistantVisibleText(msg, prepareText)();
}

export function extractAssistantCommentaryText(
  msg: AssistantTextSource,
  prepareText?: Parameters<typeof prepareAssistantVisibleText>[1],
): string {
  return prepareEmbeddedAssistantTextForPhase(msg, "commentary", prepareText)();
}

export function extractEmbeddedAssistantText(msg: AssistantHistoryMessage): string {
  const extracted =
    extractTextFromChatContent(msg.content, {
      sanitizeText: (text) => sanitizeAssistantText(text),
      joinWith: "\n",
      normalizeText: (text) => text.trimEnd(),
    }) ?? "";
  // Only apply keyword-based error rewrites when the assistant message is actually an error.
  // Otherwise normal prose that *mentions* errors (e.g. "context overflow") can get clobbered.
  // Gate on stopReason only — a non-error response with an errorMessage set (e.g. from a
  // background tool failure) should not have its content rewritten.
  return finalizeAssistantExtraction(msg.stopReason === "error", extracted);
}

/** Extract native thinking block text; signature-only blocks (no summary) surface nothing. */
export function extractAssistantThinking(msg: AssistantHistoryMessage): string {
  if (!Array.isArray(msg.content)) {
    return "";
  }
  const blocks: string[] = [];
  for (const block of msg.content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const type: unknown = Reflect.get(block, "type");
    const rawThinking = Reflect.get(block, "thinking");
    if (type === "thinking" && typeof rawThinking === "string") {
      const thinking = rawThinking.trim();
      // Empty signed summaries produce no bubble; the original block still owns API replay.
      if (thinking) {
        blocks.push(thinking);
      }
    }
  }
  return blocks.join("\n");
}

/** Project native summaries incrementally while retaining snapshot replacement semantics. */
export function createAssistantThinkingStream() {
  let reasoningProjection = createTextProjection([trimTextFilter("both")]);
  // Keep producer snapshots: comparing reconstructed prefixes would flatten each append.
  let reasoningRaw: string | undefined;
  const reasoningPrefixBlocks: string[] = [];
  let reasoningPrefix = "";
  let reasoningText = "";
  return {
    get text() {
      return reasoningText;
    },
    update(input: string | AssistantHistoryMessage["content"], fallback?: string) {
      let tail: ThinkingContent | undefined;
      let prefixLength = 0;
      let prefixUnchanged = typeof input !== "string" && reasoningRaw !== undefined;
      if (Array.isArray(input)) {
        for (const block of input) {
          if (block?.type !== "thinking" || typeof block.thinking !== "string") {
            continue;
          }
          if (tail) {
            if (reasoningPrefixBlocks[prefixLength] !== tail.thinking) {
              prefixUnchanged = false;
              reasoningPrefixBlocks[prefixLength] = tail.thinking;
            }
            prefixLength++;
          }
          tail = block;
        }
      }
      if (!prefixUnchanged || reasoningPrefixBlocks.length !== prefixLength) {
        prefixUnchanged = false;
        reasoningPrefixBlocks.length = prefixLength;
        reasoningPrefix =
          prefixLength === 0
            ? ""
            : reasoningPrefixBlocks
                .map((raw) => raw.trim())
                .filter(Boolean)
                .join("\n");
      }
      const text = typeof input === "string" ? input : (tail?.thinking ?? "");
      const append =
        tail && reasoningRaw !== undefined
          ? readAssistantThinkingAppend(tail, reasoningRaw)
          : undefined;
      const previousTail = reasoningProjection.text;
      const projected =
        text === reasoningRaw
          ? { text: previousTail, delta: "" }
          : append !== undefined
            ? reasoningProjection.append(append)
            : reasoningProjection.replace(text);
      reasoningRaw = typeof input === "string" ? undefined : text;
      // Only an unchanged prefix plus a producer-proven tail append can extend the
      // combined summary. Snapshot corrections still replace the complete projection.
      let delta = prefixUnchanged ? projected.delta : null;
      if (delta !== null && !previousTail && projected.text && reasoningPrefix) {
        delta = "\n" + delta;
      }
      reasoningText = !reasoningPrefix
        ? projected.text
        : delta !== null
          ? reasoningText + delta
          : reasoningPrefix + (projected.text ? "\n" : "") + projected.text;
      if (!reasoningText && fallback?.trim()) {
        reasoningText = fallback.trim();
        delta = null;
        reasoningRaw = undefined;
        // A fallback is not part of the native snapshot's prefix.
        reasoningProjection = createTextProjection([trimTextFilter("both")]);
      }
      projected.text = reasoningText;
      projected.delta = delta;
      return projected;
    },
  };
}

export function formatReasoningMessage(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) {
    return "";
  }
  // Keep a plain prefix so existing parsing/detection keeps working.
  // Note: Underscore markdown cannot span multiple lines on Telegram, so we wrap
  // each non-empty line separately.
  const italicLines = trimmed
    .split("\n")
    .map((line) => (line ? `_${line}_` : line))
    .join("\n");
  return `Thinking\n\n${italicLines}`;
}

type ThinkTaggedSplitBlock =
  | { type: "thinking"; thinking: string }
  | { type: "text"; text: string };

const THINKING_TAG_NAME_PATTERN = String.raw`(?:(?:antml:|mm:)?(?:think(?:ing)?|thought)|antthinking)`;
const THINKING_TAG_OPEN_RE = new RegExp(String.raw`<\s*${THINKING_TAG_NAME_PATTERN}\s*>`, "i");
const THINKING_TAG_CLOSE_RE = new RegExp(
  String.raw`<\s*\/\s*${THINKING_TAG_NAME_PATTERN}\s*>`,
  "i",
);
const THINKING_TAG_SCAN_RE = new RegExp(
  String.raw`<\s*(\/?)\s*${THINKING_TAG_NAME_PATTERN}\s*>`,
  "gi",
);
const THINKING_TAG_EXACT_RE = new RegExp(
  String.raw`^<\s*(\/?)\s*${THINKING_TAG_NAME_PATTERN}\s*>$`,
  "i",
);

export type ThinkingTagStreamState = {
  scannedOffset: number;
  pendingTagStart?: number;
  inThinking: boolean;
  extracted: string;
  lastMatchEnd: number;
  lastTag?: { type: "open" | "close"; end: number };
};

export function createAssistantStreamBlockState() {
  return { reasoningDepth: 0, final: false, inlineCode: createInlineCodeState() };
}

export function createThinkingTagStreamState(): ThinkingTagStreamState {
  return {
    scannedOffset: 0,
    inThinking: false,
    extracted: "",
    lastMatchEnd: 0,
  };
}

function splitThinkingTaggedText(text: string): ThinkTaggedSplitBlock[] | null {
  const trimmedStart = text.trimStart();
  // Avoid false positives: only treat it as structured thinking when it begins
  // with a think tag (common for local/OpenAI-compat providers that emulate
  // reasoning blocks via tags).
  if (
    !trimmedStart.startsWith("<") ||
    !THINKING_TAG_OPEN_RE.test(trimmedStart) ||
    !THINKING_TAG_CLOSE_RE.test(text)
  ) {
    return null;
  }

  let inThinking = false;
  let cursor = 0;
  const blocks: ThinkTaggedSplitBlock[] = [];

  const pushBlock = (type: ThinkTaggedSplitBlock["type"], value: string) => {
    const content = type === "thinking" ? value.trim() : value;
    if (content) {
      blocks.push(type === "thinking" ? { type, thinking: content } : { type, text: content });
    }
  };

  for (const match of text.matchAll(THINKING_TAG_SCAN_RE)) {
    const index = match.index;
    const isClose = match[1]?.includes("/") ?? false;

    // Ignore nested opens and unmatched closes.
    if (isClose !== inThinking) {
      continue;
    }
    pushBlock(inThinking ? "thinking" : "text", text.slice(cursor, index));
    cursor = index + match[0].length;
    inThinking = !isClose;
  }

  if (inThinking) {
    return null;
  }
  pushBlock("text", text.slice(cursor));

  return blocks.some((block) => block.type === "thinking") ? blocks : null;
}

export function promoteThinkingTagsToBlocks(message: AssistantHistoryMessage): void {
  if (
    !Array.isArray(message.content) ||
    message.content.some((block) => block && typeof block === "object" && block.type === "thinking")
  ) {
    return;
  }

  const next: AssistantHistoryMessage["content"] = [];
  let changed = false;

  for (const block of message.content) {
    if (!block || typeof block !== "object" || !("type" in block) || block.type !== "text") {
      next.push(block);
      continue;
    }
    const split = splitThinkingTaggedText(block.text);
    if (!split) {
      next.push(block);
      continue;
    }
    changed = true;
    for (const part of split) {
      if (part.type === "thinking") {
        next.push({ type: "thinking", thinking: part.thinking });
      } else if (part.type === "text") {
        const cleaned = trimTextPreservingCode(part.text, "start");
        if (cleaned) {
          next.push({ type: "text", text: cleaned });
        }
      }
    }
  }

  if (!changed) {
    return;
  }
  message.content = next;
}

export function extractThinkingFromTaggedText(text: string): string {
  if (!text) {
    return "";
  }
  let result = "";
  let lastIndex = 0;
  let inThinking = false;
  for (const match of text.matchAll(THINKING_TAG_SCAN_RE)) {
    const idx = match.index;
    if (inThinking) {
      result += text.slice(lastIndex, idx);
    }
    const isClose = match[1] === "/";
    inThinking = !isClose;
    lastIndex = idx + match[0].length;
  }
  return result.trim();
}

export function extractThinkingFromTaggedStream(
  text: string,
  state: ThinkingTagStreamState,
  delta: string,
): string {
  // Indexing the growing rope flattens the entire reply on each token. Scan the
  // appended chunk directly; a checkpoint reset still needs its unscanned prefix.
  const unscanned =
    text.length - state.scannedOffset === delta.length ? delta : text.slice(state.scannedOffset);
  for (let offset = 0; offset < unscanned.length; offset += 1) {
    const index = state.scannedOffset + offset;
    const char = unscanned[offset];
    if (char === "<") {
      state.pendingTagStart = index;
      continue;
    }
    if (char !== ">" || state.pendingTagStart === undefined) {
      continue;
    }
    const start = state.pendingTagStart;
    state.pendingTagStart = undefined;
    const match = THINKING_TAG_EXACT_RE.exec(text.slice(start, index + 1));
    if (!match) {
      continue;
    }
    if (state.inThinking) {
      state.extracted += text.slice(state.lastMatchEnd, start);
    }
    const isClose = match[1] === "/";
    state.inThinking = !isClose;
    state.lastMatchEnd = index + 1;
    state.lastTag = { type: isClose ? "close" : "open", end: index + 1 };
  }
  state.scannedOffset = text.length;

  const closed = state.extracted.trim();
  if (closed || state.lastTag?.type !== "open") {
    return closed;
  }
  return text.slice(state.lastTag.end).trim();
}
