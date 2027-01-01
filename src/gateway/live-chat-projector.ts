import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { buildCodeSpanIndex } from "../../packages/markdown-core/src/code-spans.js";
import {
  createRuntimeContextFinalTextFilter,
  createRuntimeContextStreamingTextFilter,
} from "../agents/internal-runtime-context-stream.js";
import { splitTrailingDirective } from "../auto-reply/reply/streaming-directives.js";
import { inboundMetadataTextFilter } from "../auto-reply/reply/strip-inbound-meta.js";
import {
  isRelativeAssistantMediaReference,
  splitMediaOutput,
  unwrapAssistantMediaDirective,
} from "../media/parse-output.js";
import { resolveAssistantEventPhase } from "../shared/chat-message-content.js";
import { assistantVisibleTextFilters } from "../shared/text/assistant-visible-text.js";
import {
  canReuseMarkdownOwnershipForAppend,
  findCodeOwnership,
  isInsideCode,
} from "../shared/text/code-regions.js";
import {
  applyTextFilters,
  createConditionalTextProjector,
  createTextProjection,
  type TextFilter,
  type TextProjection,
  type TextProjectionEvictionPrefix,
  type TextProjector,
} from "../shared/text/text-projection.js";
import { cleanDeferredFinalText } from "../tts/captioned-final.js";
import { inlineDirectiveDisplayTextFilter } from "../utils/directive-tags.js";
import type { AssistantTextSnapshot } from "./agent-event-assistant-text.js";
import { stripAssistantMediaDirectivesForDisplay } from "./chat-display-projection.helpers.js";

export const MAX_LIVE_CHAT_BUFFER_CHARS = 500_000;
const MEDIA_DIRECTIVE_PREFIX = "MEDIA:";
const MAX_MANAGED_MEDIA_URL_CHARS = 4096;
const MAX_MEDIA_EVICTION_PREFIX_CHARS = MAX_MANAGED_MEDIA_URL_CHARS + 64;

export function capLiveAssistantText(snapshot: AssistantTextSnapshot): string {
  const { text, scope } = snapshot;
  if (text.length <= MAX_LIVE_CHAT_BUFFER_CHARS) {
    return text;
  }
  const capped = sliceUtf16Safe(text, -MAX_LIVE_CHAT_BUFFER_CHARS);
  if (scope) {
    const retired = text.length - capped.length;
    const retiredAfterPrefix = Math.max(0, retired - scope.prefix.length);
    scope.boundaryNewlines =
      retiredAfterPrefix > scope.separatorLength
        ? 0
        : Math.max(0, scope.boundaryNewlines - retiredAfterPrefix);
    scope.separatorLength = Math.max(0, scope.separatorLength - retiredAfterPrefix);
    scope.prefix = sliceUtf16Safe(scope.prefix, retired);
  }
  return capped;
}

function stripLiveSpeech(text: string): string {
  return text.includes("[[") ? cleanDeferredFinalText(text) : text;
}

function trailingWhitespaceStart(text: string): number {
  let index = text.length;
  while (index > 0 && /\s/u.test(text[index - 1]!)) {
    index -= 1;
  }
  return index;
}

function normalizeSettledMediaWhitespaceLines(
  text: string,
  firstLineAtLineStart: boolean,
  unicodeBlankLines = true,
): string {
  let result = "";
  let lineStart = 0;
  let lineHasNonWhitespace = !firstLineAtLineStart;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? "";
    if (char === "\r" || char === "\n") {
      result += lineHasNonWhitespace ? text.slice(lineStart, index) : "";
      result += char;
      lineStart = index + 1;
      lineHasNonWhitespace = false;
      continue;
    }
    if (unicodeBlankLines ? /\S/u.test(char) : char !== " " && char !== "\t") {
      lineHasNonWhitespace = true;
    }
  }
  result += lineHasNonWhitespace ? text.slice(lineStart) : "";
  return result;
}

export function normalizeLiveAssistantBufferedText(
  text: string,
  options?: {
    final?: boolean;
    managedMediaUrls?: readonly string[];
    streaming?: boolean;
  },
): string {
  return applyTextFilters(
    text,
    createLiveAssistantTextFilters({
      ...options,
      streaming: options?.streaming === true,
      pendingMediaTail: options?.final !== true,
    }),
  );
}

function stripPendingLiveAssistantTail(text: string): string {
  const trailing = splitTrailingDirective(text);
  const parsedTail = trailing.tail
    ? splitMediaOutput(trailing.tail, {
        extractAudioDirectives: false,
      })
    : undefined;
  return parsedTail?.mediaUrls?.length &&
    parsedTail.mediaUrls.every((url) => !isRelativeAssistantMediaReference(url))
    ? text
    : trailing.text;
}

const pendingLiveAssistantTailFilter: TextFilter = {
  transform: stripPendingLiveAssistantTail,
  create: () => {
    let previousChar = "";
    let openBrackets = false;
    let possibleMediaLine = true;
    let mediaWrapper = "";
    let mediaWrapperLength = 0;
    let backtickGap = false;
    let mediaPrefixLength = 0;
    let mediaPrefixComplete = false;
    let sourceLength = 0;

    const resetMediaLine = () => {
      possibleMediaLine = true;
      mediaWrapper = "";
      mediaWrapperLength = 0;
      backtickGap = false;
      mediaPrefixLength = 0;
      mediaPrefixComplete = false;
    };

    return createConditionalTextProjector(
      stripPendingLiveAssistantTail,
      (input) => {
        const delta = input.delta;
        const chars =
          delta === null || input.text.length !== sourceLength + delta.length
            ? (resetMediaLine(), input.text)
            : delta;
        for (const char of chars) {
          if (previousChar === "[" && char === "[") {
            openBrackets = true;
          } else if (previousChar === "]" && char === "]") {
            openBrackets = false;
          }
          previousChar = char;
          if (char === "\n" || char === "\r") {
            resetMediaLine();
            continue;
          }
          if (!possibleMediaLine || mediaPrefixComplete) {
            continue;
          }
          if (mediaPrefixLength > 0) {
            if (mediaPrefixLength < 5) {
              if (char.toUpperCase() === "MEDIA"[mediaPrefixLength]) {
                mediaPrefixLength += 1;
              } else {
                possibleMediaLine = false;
              }
              continue;
            }
            if (char === ":") {
              mediaPrefixLength = 6;
              mediaPrefixComplete = true;
            } else {
              possibleMediaLine = false;
            }
            continue;
          }
          if (!mediaWrapper) {
            if (/\s/u.test(char)) {
              continue;
            }
            if (char === "*" || char === "_") {
              mediaWrapper = "marker";
              mediaWrapperLength = 1;
              continue;
            }
            if (char === "`") {
              mediaWrapper = "`";
              mediaWrapperLength = 1;
              continue;
            }
            if (char.toUpperCase() === "M") {
              mediaPrefixLength = 1;
              continue;
            }
            possibleMediaLine = false;
            continue;
          }
          if (mediaWrapper === "`") {
            if (char === "`") {
              if (backtickGap) {
                possibleMediaLine = false;
              } else {
                mediaWrapperLength += 1;
              }
              continue;
            }
            if (/\s/u.test(char)) {
              backtickGap = true;
              continue;
            }
            if (char.toUpperCase() === "M") {
              mediaPrefixLength = 1;
              continue;
            }
            possibleMediaLine = false;
            continue;
          }
          if (char === "*" || char === "_") {
            if (mediaWrapperLength < 2) {
              mediaWrapperLength += 1;
            } else {
              possibleMediaLine = false;
            }
            continue;
          }
          if (char.toUpperCase() === "M") {
            mediaPrefixLength = 1;
            continue;
          }
          possibleMediaLine = false;
        }
        sourceLength = input.text.length;
        return openBrackets || previousChar === "[" || (possibleMediaLine && mediaPrefixLength > 0);
      },
      undefined,
      (input) => {
        const lineStart = Math.max(input.text.lastIndexOf("\n"), input.text.lastIndexOf("\r")) + 1;
        const mediaPrefix = !possibleMediaLine
          ? ""
          : mediaPrefixComplete
            ? MEDIA_DIRECTIVE_PREFIX
            : mediaPrefixLength > 0
              ? MEDIA_DIRECTIVE_PREFIX.slice(0, mediaPrefixLength)
              : "";
        let bracketPrefix = "";
        let bracketOrder = input.text.length;
        if (openBrackets) {
          const marker = input.text.lastIndexOf("[[");
          bracketPrefix = "[[";
          bracketOrder = marker >= 0 ? marker : Math.max(0, input.text.length - 2);
        } else if (previousChar === "[") {
          bracketPrefix = "[";
          bracketOrder = Math.max(0, input.text.length - 1);
        }
        const prefix = mediaPrefix + bracketPrefix;
        return prefix ? { prefix, order: mediaPrefix ? lineStart : bracketOrder } : undefined;
      },
    );
  },
};

function mediaValuePrefix(partial: string, target: string): boolean {
  return target.startsWith(partial);
}

/**
 * Reconstruct only the evicted prefix of a managed MEDIA line. Keeping the exact URL
 * prefix lets the retained suffix reach canonical parser parity without copying an
 * unbounded line payload into the live projection carry.
 */
function managedMediaEvictionPrefix(
  text: string,
  managedMediaUrls: readonly string[],
  streaming = false,
): TextProjectionEvictionPrefix | undefined {
  const lineStart = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
  const rawLine = text.slice(lineStart).replace(/^[ \t]+/u, "");
  if (!rawLine) {
    return undefined;
  }
  const probedLine = rawLine.slice(0, MAX_MEDIA_EVICTION_PREFIX_CHARS);
  let wrapper = "";
  let directive = probedLine;
  const first = probedLine[0] ?? "";
  if ("*_`".includes(first)) {
    let end = 1;
    while (probedLine[end] === first) {
      end += 1;
    }
    if (first !== "`" && end > 2) {
      return undefined;
    }
    wrapper = probedLine.slice(0, end);
    let contentStart = end;
    if (first === "`") {
      while (contentStart < probedLine.length && /\s/u.test(probedLine[contentStart]!)) {
        contentStart += 1;
      }
    }
    directive = probedLine.slice(contentStart);
    if (!directive) {
      return { prefix: rawLine, order: lineStart };
    }
  }
  const directivePrefix = MEDIA_DIRECTIVE_PREFIX.toLowerCase();
  if (directive.length <= directivePrefix.length) {
    return directivePrefix.startsWith(directive.toLowerCase())
      ? { prefix: rawLine, order: lineStart }
      : undefined;
  }
  if (!directive.slice(0, directivePrefix.length).toLowerCase().startsWith(directivePrefix)) {
    return undefined;
  }
  if (directive.slice(0, directivePrefix.length).toLowerCase() !== directivePrefix) {
    return undefined;
  }
  const directiveHead = probedLine.slice(
    0,
    probedLine.length - directive.length + directivePrefix.length,
  );
  if (rawLine.length > probedLine.length) {
    return streaming ? { prefix: directiveHead, order: lineStart } : undefined;
  }
  const payload = directive.slice(directivePrefix.length);
  if (!payload) {
    return { prefix: directiveHead, order: lineStart };
  }
  const leadingWhitespace = payload.length - payload.trimStart().length;
  const value = payload.slice(leadingWhitespace);
  if (!value) {
    return { prefix: directiveHead, order: lineStart };
  }
  for (const rawUrl of managedMediaUrls) {
    const url = rawUrl.trim();
    if (!url || url.length > MAX_MANAGED_MEDIA_URL_CHARS) {
      continue;
    }
    if (mediaValuePrefix(value, url)) {
      return { prefix: rawLine, order: lineStart };
    }
    if (!value.startsWith(url)) {
      continue;
    }
    const trailing = value.slice(url.length);
    if (wrapper) {
      if (wrapper[0] === "`") {
        const closing = trailing.trimStart();
        if (/^[ \t]*`*$/u.test(trailing) && (closing === "" || wrapper.startsWith(closing))) {
          return { prefix: rawLine, order: lineStart };
        }
        return undefined;
      }
      if (!trailing || trailing === wrapper || wrapper.startsWith(trailing)) {
        return { prefix: rawLine, order: lineStart };
      }
      return undefined;
    }
    if (/^[ \t]*$/u.test(trailing)) {
      return {
        prefix: `${directiveHead}${payload.slice(0, leadingWhitespace)}${url}`,
        order: lineStart,
      };
    }
    return undefined;
  }
  if (!streaming) {
    return undefined;
  }
  return { prefix: rawLine, order: lineStart };
}

function removedTrailingMediaLineRange(
  source: string,
  visible: string,
): { start: number; end: number } | undefined {
  let end = source.length;
  while (end > 0 && /\s/u.test(source[end - 1] ?? "")) {
    end -= 1;
  }
  if (end === 0) {
    return undefined;
  }
  const lineStart =
    Math.max(source.lastIndexOf("\n", end - 1), source.lastIndexOf("\r", end - 1)) + 1;
  const line = source.slice(lineStart, end);
  return unwrapAssistantMediaDirective(line) !== undefined && !visible.trimEnd().endsWith(line)
    ? { start: lineStart, end }
    : undefined;
}

function findParagraphState(text: string): {
  paragraphStart: number;
  lineHasNonBlankChar: boolean;
} {
  let paragraphStart = 0;
  let lineHasNonBlankChar = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? "";
    if (char === "\r" || char === "\n") {
      if (char === "\n" && text[index - 1] === "\r") {
        if (paragraphStart === index) {
          paragraphStart = index + 1;
        }
        lineHasNonBlankChar = false;
        continue;
      }
      if (!lineHasNonBlankChar) {
        paragraphStart = index + 1;
      }
      lineHasNonBlankChar = false;
      continue;
    }
    if (char !== " " && char !== "\t") {
      lineHasNonBlankChar = true;
    }
  }
  return { paragraphStart, lineHasNonBlankChar };
}

/**
 * A removed media line can become code when a later delta closes an inline backtick run that
 * started before it in the same paragraph. Only those lines need Markdown ownership rechecks.
 */
function findAtRiskRemovedMediaLineStarts(
  source: string,
  managedUrls: readonly string[],
  paragraphStart: number,
): number[] {
  if (!source.includes("`") || !/media:/iu.test(source) || managedUrls.length === 0) {
    return [];
  }
  const paragraph = source.slice(paragraphStart);
  const codeSpans = buildCodeSpanIndex(paragraph);
  if (!codeSpans.inlineState.open) {
    return [];
  }
  const ownership = findCodeOwnership(source);
  const atRisk: number[] = [];
  for (const match of paragraph.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/gu)) {
    const raw = match[0];
    if (!raw) {
      continue;
    }
    const line = raw.replace(/(?:\r\n|\r|\n)$/u, "");
    const lineOffset = match.index ?? 0;
    const lineStart = paragraphStart + lineOffset;
    const directive = unwrapAssistantMediaDirective(line);
    if (!directive || !managedUrls.some((url) => directive.includes(url))) {
      continue;
    }
    if (isInsideCode(lineStart, ownership.regions)) {
      continue;
    }
    // A standalone backtick-wrapped directive opens its own span at the line start;
    // only a span opened before the media line can restore it as literal code.
    if (lineOffset > 0 && codeSpans.isInside(lineOffset - 1) && codeSpans.isInside(lineOffset)) {
      atRisk.push(lineStart);
    }
  }
  return atRisk;
}

/** Parse complete managed-media lines once, then extend only Markdown-safe prose. */
function createMediaDirectiveDisplayFilter(
  managedMediaUrls: readonly string[],
  final: boolean,
): TextFilter {
  const managedUrls = managedMediaUrls.map((url) => url.trim()).filter(Boolean);
  const transform = (text: string) =>
    stripAssistantMediaDirectivesForDisplay(
      final ? text : stripPendingLiveAssistantTail(text),
      managedMediaUrls,
    );
  if (final) {
    return {
      activationTokens: [MEDIA_DIRECTIVE_PREFIX],
      evictionPrefix: (text) => managedMediaEvictionPrefix(text, managedMediaUrls),
      transform,
    };
  }

  return {
    transform,
    create: (): TextProjector => {
      let source = "";
      let visible = "";
      let identity = true;
      let active = false;
      let mediaRemovalPending = false;
      let pendingMediaLineStart: number | undefined;
      let pendingTrailingWhitespace = "";
      let pendingTrailingWhitespaceStartsAfterContent = false;
      let paragraphStart = 0;
      let lineHasNonBlankChar = false;
      let atRiskRemovedMediaLineStarts: number[] = [];
      let ownership: ReturnType<typeof findCodeOwnership> | undefined;
      let lineStart = 0;
      let linePrefixLength = 0;
      let lineWrapper = "";
      let lineWrapperHasGap = false;
      let linePrefixPossible = true;
      let linePrefixComplete = false;
      let lineHasContent = false;
      let lineHasNonWhitespace = false;

      const capturePendingTrailingWhitespace = () => {
        const sourceStart = trailingWhitespaceStart(source);
        const visibleStart = trailingWhitespaceStart(visible);
        let sourceEnd = source.length;
        let visibleEnd = visible.length;
        while (sourceEnd > sourceStart && visibleEnd > visibleStart) {
          if (source[sourceEnd - 1] !== visible[visibleEnd - 1]) {
            break;
          }
          sourceEnd -= 1;
          visibleEnd -= 1;
        }
        pendingTrailingWhitespace = source.slice(sourceStart, sourceEnd);
        const whitespaceLineStart =
          Math.max(
            source.lastIndexOf("\n", sourceStart - 1),
            source.lastIndexOf("\r", sourceStart - 1),
          ) + 1;
        pendingTrailingWhitespaceStartsAfterContent =
          sourceStart > whitespaceLineStart &&
          /\S/u.test(source.slice(whitespaceLineStart, sourceStart));
      };

      const advanceLineProbe = (char: string, lineHasNonWhitespaceBefore: boolean) => {
        if (!linePrefixPossible || linePrefixComplete) {
          return;
        }
        if (!lineHasNonWhitespaceBefore && /\s/u.test(char)) {
          return;
        }
        if (linePrefixLength === 0) {
          if (lineWrapper.startsWith("`")) {
            if (char === "`") {
              if (lineWrapperHasGap) {
                linePrefixPossible = false;
              } else {
                lineWrapper += char;
              }
              return;
            }
            if (/\s/u.test(char)) {
              lineWrapperHasGap = true;
              return;
            }
            if (char.toUpperCase() === MEDIA_DIRECTIVE_PREFIX[0]) {
              linePrefixLength = 1;
              return;
            }
            linePrefixPossible = false;
            return;
          }
          if (lineWrapper) {
            if (char === lineWrapper[0] && lineWrapper.length < 2) {
              lineWrapper += char;
              return;
            }
            if (char.toUpperCase() === MEDIA_DIRECTIVE_PREFIX[0]) {
              linePrefixLength = 1;
              return;
            }
            linePrefixPossible = false;
            return;
          }
          if (char === "`" || char === "*" || char === "_") {
            lineWrapper = char;
            lineWrapperHasGap = false;
            return;
          }
          if (char.toUpperCase() === MEDIA_DIRECTIVE_PREFIX[0]) {
            linePrefixLength = 1;
            return;
          }
          linePrefixPossible = false;
          return;
        }
        if (char.toUpperCase() === MEDIA_DIRECTIVE_PREFIX[linePrefixLength]) {
          linePrefixLength += 1;
          linePrefixComplete = linePrefixLength === MEDIA_DIRECTIVE_PREFIX.length;
        } else {
          linePrefixPossible = false;
        }
      };

      const resetLineProbe = (text: string) => {
        lineStart = 0;
        linePrefixLength = 0;
        lineWrapper = "";
        lineWrapperHasGap = false;
        linePrefixPossible = true;
        linePrefixComplete = false;
        lineHasContent = false;
        lineHasNonWhitespace = false;
        for (let index = 0; index < text.length; index += 1) {
          const char = text[index] ?? "";
          if (char === "\r" || char === "\n") {
            lineStart = index + 1;
            linePrefixLength = 0;
            lineWrapper = "";
            lineWrapperHasGap = false;
            linePrefixPossible = true;
            linePrefixComplete = false;
            lineHasContent = false;
            lineHasNonWhitespace = false;
            continue;
          }
          lineHasContent = true;
          advanceLineProbe(char, lineHasNonWhitespace);
          lineHasNonWhitespace ||= /\S/u.test(char);
        }
      };

      const reset = (text: string) => {
        source = text;
        visible = transform(text);
        identity = visible === source;
        active = source
          .split(/\r\n?|\n/)
          .some((line) => unwrapAssistantMediaDirective(line) !== undefined);
        const removedTrailingLine = removedTrailingMediaLineRange(source, visible);
        mediaRemovalPending = removedTrailingLine !== undefined;
        pendingMediaLineStart = removedTrailingLine?.start;
        capturePendingTrailingWhitespace();
        resetLineProbe(source);
        const paragraph = findParagraphState(source);
        paragraphStart = paragraph.paragraphStart;
        lineHasNonBlankChar = paragraph.lineHasNonBlankChar;
        atRiskRemovedMediaLineStarts = findAtRiskRemovedMediaLineStarts(
          source,
          managedUrls,
          paragraphStart,
        );
        ownership = undefined;
        return { text: visible, delta: null };
      };

      const projector: TextProjector = (input) => {
        const appended = input.delta;
        if (appended === null) {
          return reset(input.text);
        }
        if (appended === "") {
          return identity ? input : { text: visible, delta: "" };
        }
        if (input.text.length !== source.length + appended.length) {
          return reset(input.text);
        }

        const watchAtEntry = atRiskRemovedMediaLineStarts.length > 0;
        let ownershipMayChange = false;
        if (watchAtEntry) {
          ownershipMayChange = !canReuseMarkdownOwnershipForAppend(source, appended);
          if (ownershipMayChange) {
            ownership ??= findCodeOwnership(source);
            ownershipMayChange = !canReuseMarkdownOwnershipForAppend(source, appended, ownership);
          }
        }

        let completedMediaLine: { start: number; end: number } | undefined;
        const completedMediaLineAtRiskStarts: number[] = [];
        let completedWhitespaceOnlyLine = false;
        let nonWhitespaceAfterMediaLine = false;
        let resolvedPendingMediaRemoval = false;
        const lineHasNonWhitespaceAtEntry = lineHasNonWhitespace;
        for (let index = 0; index < appended.length; index += 1) {
          const char = appended[index] ?? "";
          const offset = source.length + index;
          if (char === "\r" || char === "\n") {
            const crlfSecond = char === "\n" && offset > 0 && input.text[offset - 1] === "\r";
            completedWhitespaceOnlyLine ||= lineHasContent && !lineHasNonWhitespace;
            if (linePrefixComplete) {
              completedMediaLine = { start: lineStart, end: offset + 1 };
              const paragraphBeforeMedia =
                paragraphStart < lineStart ? input.text.slice(paragraphStart, lineStart) : "";
              const completedMediaLineAtRisk =
                paragraphBeforeMedia.includes("`") &&
                managedUrls.some((url) => input.text.slice(lineStart, offset).includes(url)) &&
                buildCodeSpanIndex(paragraphBeforeMedia).inlineState.open;
              if (completedMediaLineAtRisk) {
                completedMediaLineAtRiskStarts.push(lineStart);
              }
              nonWhitespaceAfterMediaLine = false;
            }
            if (crlfSecond) {
              if (paragraphStart === offset) {
                paragraphStart = offset + 1;
              }
            } else if (!lineHasNonBlankChar) {
              paragraphStart = offset + 1;
            }
            lineHasNonBlankChar = false;
            lineStart = offset + 1;
            linePrefixLength = 0;
            lineWrapper = "";
            lineWrapperHasGap = false;
            linePrefixPossible = true;
            linePrefixComplete = false;
            lineHasContent = false;
            lineHasNonWhitespace = false;
            continue;
          }

          lineHasContent = true;
          lineHasNonBlankChar ||= char !== " " && char !== "\t";
          if (completedMediaLine && /\S/u.test(char)) {
            nonWhitespaceAfterMediaLine = true;
          }
          advanceLineProbe(char, lineHasNonWhitespace);
          lineHasNonWhitespace ||= /\S/u.test(char);
          if (
            mediaRemovalPending &&
            /\S/u.test(char) &&
            !linePrefixPossible &&
            !linePrefixComplete
          ) {
            resolvedPendingMediaRemoval = true;
          }
        }
        if (atRiskRemovedMediaLineStarts.some((start) => start < paragraphStart)) {
          atRiskRemovedMediaLineStarts = atRiskRemovedMediaLineStarts.filter(
            (start) => start >= paragraphStart,
          );
          ownership = undefined;
        }
        const pendingMediaParagraphEnded =
          mediaRemovalPending &&
          pendingMediaLineStart !== undefined &&
          pendingMediaLineStart < paragraphStart;

        if (!active && !completedMediaLine) {
          source = input.text;
          if (identity) {
            visible = source;
            return input;
          }
          const previousVisible = visible;
          visible = transform(source);
          identity = visible === source;
          const delta =
            visible === previousVisible
              ? ""
              : visible.startsWith(previousVisible)
                ? visible.slice(previousVisible.length)
                : null;
          return identity && delta === appended ? input : { text: visible, delta };
        }
        active ||= Boolean(completedMediaLine);
        const whitespaceOnlyLineNeedsMediaRecheck =
          completedWhitespaceOnlyLine &&
          (mediaRemovalPending || atRiskRemovedMediaLineStarts.length > 0);
        const appendSafe = !active || (!linePrefixComplete && !whitespaceOnlyLineNeedsMediaRecheck);
        if (
          !completedMediaLine &&
          !resolvedPendingMediaRemoval &&
          appendSafe &&
          !ownershipMayChange &&
          !(pendingMediaParagraphEnded && /\S/u.test(appended))
        ) {
          source = input.text;
          if (mediaRemovalPending) {
            identity = visible === source;
            return { text: visible, delta: "" };
          }
          if (identity) {
            visible = source;
            return input;
          }
          const appendedTrailingStart = trailingWhitespaceStart(appended);
          if (appendedTrailingStart === 0) {
            if (pendingTrailingWhitespace.length === 0) {
              pendingTrailingWhitespaceStartsAfterContent = lineHasNonWhitespaceAtEntry;
            }
            pendingTrailingWhitespace += appended;
            return { text: visible, delta: "" };
          }
          const firstLineStartsAfterContent =
            pendingTrailingWhitespace.length > 0
              ? pendingTrailingWhitespaceStartsAfterContent
              : lineHasNonWhitespaceAtEntry;
          const stableAppend = normalizeSettledMediaWhitespaceLines(
            pendingTrailingWhitespace + appended.slice(0, appendedTrailingStart),
            !firstLineStartsAfterContent,
            atRiskRemovedMediaLineStarts.length === 0,
          );
          pendingTrailingWhitespace = appended.slice(appendedTrailingStart);
          pendingTrailingWhitespaceStartsAfterContent = appendedTrailingStart > 0;
          visible += stableAppend;
          return { text: visible, delta: stableAppend };
        }

        const previousVisible = visible;
        source = input.text;
        visible = transform(source);
        identity = visible === source;
        capturePendingTrailingWhitespace();
        ownership = undefined;
        if (completedMediaLine && !nonWhitespaceAfterMediaLine) {
          const line = source.slice(completedMediaLine.start, completedMediaLine.end).trimEnd();
          mediaRemovalPending = Boolean(line) && !visible.trimEnd().endsWith(line);
          pendingMediaLineStart = mediaRemovalPending ? completedMediaLine.start : undefined;
        } else if (resolvedPendingMediaRemoval) {
          mediaRemovalPending = false;
          pendingMediaLineStart = undefined;
        }
        if (ownershipMayChange || completedMediaLineAtRiskStarts.length > 0) {
          ownership = findCodeOwnership(source);
        }
        if (mediaRemovalPending && pendingMediaLineStart !== undefined) {
          const pendingStart = pendingMediaLineStart;
          if (
            ownership?.regions.some(
              (region) => region.start < pendingStart && pendingStart < region.end,
            )
          ) {
            mediaRemovalPending = false;
            pendingMediaLineStart = undefined;
          }
        }
        if (atRiskRemovedMediaLineStarts.length > 0) {
          atRiskRemovedMediaLineStarts = atRiskRemovedMediaLineStarts.filter(
            (start) =>
              !ownership?.regions.some((region) => region.start < start && start < region.end),
          );
        }
        for (const start of completedMediaLineAtRiskStarts) {
          if (
            start >= paragraphStart &&
            !ownership?.regions.some((region) => region.start < start && start < region.end)
          ) {
            atRiskRemovedMediaLineStarts.push(start);
          }
        }
        const delta =
          visible === previousVisible
            ? ""
            : visible.startsWith(previousVisible)
              ? visible.slice(previousVisible.length)
              : null;
        return identity && delta === appended ? input : { text: visible, delta };
      };
      projector.getEvictionPrefix = () =>
        managedMediaEvictionPrefix(source, managedMediaUrls, true);
      return projector;
    },
  };
}

/** One run-owned display chain; replacements rebuild every syntax and visibility probe. */
function createLiveAssistantTextFilters(options?: {
  managedMediaUrls?: readonly string[];
  final?: boolean;
  streaming?: boolean;
  runtimeContextInitialLineStart?: boolean;
  runtimeContextInitialDepth?: number;
  pendingMediaTail?: boolean;
}): readonly TextFilter[] {
  const streaming = options?.streaming ?? options?.final !== true;
  const pendingMediaTail = options?.pendingMediaTail ?? streaming;
  const managedMediaUrls = [...(options?.managedMediaUrls ?? [])];
  return [
    inlineDirectiveDisplayTextFilter,
    streaming
      ? createRuntimeContextStreamingTextFilter({
          initialLineStart: options?.runtimeContextInitialLineStart,
          initialProtectedDepth: options?.runtimeContextInitialDepth,
        })
      : createRuntimeContextFinalTextFilter({
          initialProtectedDepth: options?.runtimeContextInitialDepth,
        }),
    { activationTokens: ["tts"], transform: stripLiveSpeech },
    ...assistantVisibleTextFilters("live-chat", streaming),
    inboundMetadataTextFilter(streaming, {
      preserveBoundaryWhitespace: true,
      withholdUnclosedActiveMemory: true,
    }),
    ...(managedMediaUrls.length
      ? [createMediaDirectiveDisplayFilter(managedMediaUrls, Boolean(options?.final))]
      : []),
    ...(pendingMediaTail ? [pendingLiveAssistantTailFilter] : []),
  ];
}

export function createLiveAssistantTextProjection(options?: {
  managedMediaUrls?: readonly string[];
  final?: boolean;
  streaming?: boolean;
  runtimeContextInitialLineStart?: boolean;
  runtimeContextInitialDepth?: number;
  pendingMediaTail?: boolean;
}) {
  const projection = createTextProjection(createLiveAssistantTextFilters(options));
  const present = (result: TextProjection, replace = false) => {
    return {
      text: result.text,
      suppress: !result.text,
      delta: replace ? null : result.delta,
    };
  };
  return {
    get source() {
      return projection.source;
    },
    getEvictionPrefix: () => projection.getEvictionPrefix?.()?.prefix,
    getEvictionCarry: () => projection.getEvictionPrefix?.(),
    append: (
      delta: string,
      preparedSource?: string,
      appendOptions?: { sourceIsAppend?: boolean },
    ) => present(projection.append(delta, preparedSource, appendOptions)),
    replace: (text: string) => present(projection.replace(text), true),
  };
}

export function projectLiveAssistantBufferedText(rawText: string): {
  text: string;
  suppress: boolean;
} {
  return { text: rawText, suppress: !rawText };
}

export function shouldSuppressAssistantEventForLiveChat(data: unknown): boolean {
  return resolveAssistantEventPhase(data) === "commentary";
}
