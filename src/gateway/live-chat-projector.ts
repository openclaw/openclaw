import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  runtimeContextFinalTextFilter,
  runtimeContextStreamingTextFilter,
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
    let mediaPrefixLength = 0;
    let mediaPrefixComplete = false;
    return createConditionalTextProjector(
      stripPendingLiveAssistantTail,
      (input) => {
        for (const char of input.delta ?? input.text) {
          if (previousChar === "[" && char === "[") {
            openBrackets = true;
          } else if (previousChar === "]" && char === "]") {
            openBrackets = false;
          }
          previousChar = char;
          if (char === "\n" || char === "\r") {
            possibleMediaLine = true;
            mediaPrefixLength = 0;
            mediaPrefixComplete = false;
          } else if (possibleMediaLine && mediaPrefixLength < 5) {
            if (mediaPrefixLength === 0 && /\s/u.test(char)) {
              continue;
            }
            if (mediaPrefixLength === 0 && "*_`".includes(char)) {
              continue;
            }
            possibleMediaLine = char.toUpperCase() === "MEDIA"[mediaPrefixLength];
            if (possibleMediaLine) {
              mediaPrefixLength += 1;
            } else {
              mediaPrefixLength = 0;
            }
          } else if (possibleMediaLine && mediaPrefixLength === 5 && !mediaPrefixComplete) {
            if (char === ":") {
              mediaPrefixComplete = true;
            } else {
              possibleMediaLine = false;
              mediaPrefixLength = 0;
            }
          }
        }
        return openBrackets || previousChar === "[" || (possibleMediaLine && mediaPrefixLength > 0);
      },
      undefined,
      (input) => {
        const lineStart = Math.max(input.text.lastIndexOf("\n"), input.text.lastIndexOf("\r")) + 1;
        const mediaPrefix = !possibleMediaLine
          ? ""
          : mediaPrefixLength === 5 && mediaPrefixComplete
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
    directive = probedLine.slice(end);
    if (!directive) {
      return { prefix: wrapper, order: lineStart };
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
  // An unfinished media line can still become a managed relative reference. Keep its
  // bounded source prefix so the retained suffix remains withheld until the line settles.
  return { prefix: rawLine, order: lineStart };
}

function hasRemovedTrailingMediaDirective(source: string, visible: string): boolean {
  let end = source.length;
  while (end > 0 && /\s/u.test(source[end - 1] ?? "")) {
    end -= 1;
  }
  if (end === 0) {
    return false;
  }
  const lineStart =
    Math.max(source.lastIndexOf("\n", end - 1), source.lastIndexOf("\r", end - 1)) + 1;
  const line = source.slice(lineStart, end);
  return unwrapAssistantMediaDirective(line) !== undefined && !visible.trimEnd().endsWith(line);
}

/** Parse complete managed-media lines once, then extend only Markdown-safe prose. */
function createMediaDirectiveDisplayFilter(
  managedMediaUrls: readonly string[],
  final: boolean,
): TextFilter {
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
      let pendingTrailingWhitespace = "";
      let lineStart = 0;
      let linePrefixLength = 0;
      let lineWrapper = "";
      let linePrefixPossible = true;
      let linePrefixComplete = false;
      let lineHasContent = false;
      let lineHasNonWhitespace = false;

      const capturePendingTrailingWhitespace = () => {
        const sourceTrailingWhitespace = source.match(/\s*$/u)?.[0] ?? "";
        const visibleTrailingWhitespace = visible.match(/\s*$/u)?.[0] ?? "";
        let sharedSuffixLength = 0;
        while (
          sharedSuffixLength < sourceTrailingWhitespace.length &&
          sharedSuffixLength < visibleTrailingWhitespace.length &&
          sourceTrailingWhitespace[sourceTrailingWhitespace.length - sharedSuffixLength - 1] ===
            visibleTrailingWhitespace[visibleTrailingWhitespace.length - sharedSuffixLength - 1]
        ) {
          sharedSuffixLength += 1;
        }
        pendingTrailingWhitespace = sourceTrailingWhitespace.slice(
          0,
          sourceTrailingWhitespace.length - sharedSuffixLength,
        );
      };

      const advanceLineProbe = (char: string, lineHasNonWhitespaceBefore: boolean) => {
        if (!linePrefixPossible || linePrefixComplete) {
          return;
        }
        if (!lineHasNonWhitespaceBefore && /\s/u.test(char)) {
          return;
        }
        if (linePrefixLength === 0 && !lineWrapper) {
          if ("*_`".includes(char)) {
            lineWrapper = char;
            return;
          }
          if (char.toUpperCase() === MEDIA_DIRECTIVE_PREFIX[0]) {
            linePrefixLength = 1;
            linePrefixComplete = linePrefixLength === MEDIA_DIRECTIVE_PREFIX.length;
            return;
          }
          linePrefixPossible = false;
          return;
        }
        if (lineWrapper && linePrefixLength === 0) {
          if (char === lineWrapper[0] && (lineWrapper[0] === "`" || lineWrapper.length < 2)) {
            lineWrapper += char;
            return;
          }
          if (char.toUpperCase() === MEDIA_DIRECTIVE_PREFIX[0]) {
            linePrefixLength = 1;
            linePrefixComplete = linePrefixLength === MEDIA_DIRECTIVE_PREFIX.length;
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
        mediaRemovalPending = hasRemovedTrailingMediaDirective(source, visible);
        capturePendingTrailingWhitespace();
        resetLineProbe(source);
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

        let completedMediaLine: { start: number; end: number } | undefined;
        let completedWhitespaceOnlyLine = false;
        let nonWhitespaceAfterMediaLine = false;
        let resolvedPendingMediaRemoval = false;
        for (let index = 0; index < appended.length; index += 1) {
          const char = appended[index] ?? "";
          const offset = source.length + index;
          if (char === "\r" || char === "\n") {
            completedWhitespaceOnlyLine ||= lineHasContent && !lineHasNonWhitespace;
            if (linePrefixComplete) {
              completedMediaLine = { start: lineStart, end: offset + 1 };
              nonWhitespaceAfterMediaLine = false;
            }
            lineStart = offset + 1;
            linePrefixLength = 0;
            lineWrapper = "";
            linePrefixPossible = true;
            linePrefixComplete = false;
            lineHasContent = false;
            lineHasNonWhitespace = false;
            continue;
          }

          lineHasContent = true;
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

        if (!active && !completedMediaLine) {
          source = input.text;
          visible = source;
          return input;
        }
        active ||= Boolean(completedMediaLine);
        // Once a media line is removed, later prose cannot make it block code or
        // change its ownership. Defer another parse until a new MEDIA line completes.
        const appendSafe = !active || (!linePrefixComplete && !completedWhitespaceOnlyLine);
        if (!completedMediaLine && !resolvedPendingMediaRemoval && appendSafe) {
          source = input.text;
          if (mediaRemovalPending) {
            identity = visible === source;
            return { text: visible, delta: "" };
          }
          if (identity) {
            visible = source;
            return input;
          }
          const nextVisible = pendingTrailingWhitespace + appended;
          const stableEnd = nextVisible.search(/\s*$/u);
          const stableAppend = nextVisible.slice(0, stableEnd);
          pendingTrailingWhitespace = nextVisible.slice(stableEnd);
          visible += stableAppend;
          return { text: visible, delta: stableAppend };
        }

        const previousVisible = visible;
        source = input.text;
        visible = transform(source);
        identity = visible === source;
        capturePendingTrailingWhitespace();
        if (completedMediaLine && !nonWhitespaceAfterMediaLine) {
          const line = source.slice(completedMediaLine.start, completedMediaLine.end).trimEnd();
          mediaRemovalPending = Boolean(line) && !visible.trimEnd().endsWith(line);
        } else if (resolvedPendingMediaRemoval) {
          mediaRemovalPending = false;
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
}): readonly TextFilter[] {
  const streaming = options?.streaming ?? options?.final !== true;
  const managedMediaUrls = [...(options?.managedMediaUrls ?? [])];
  return [
    inlineDirectiveDisplayTextFilter,
    streaming ? runtimeContextStreamingTextFilter : runtimeContextFinalTextFilter,
    { activationTokens: ["tts"], transform: stripLiveSpeech },
    ...assistantVisibleTextFilters("live-chat", streaming),
    inboundMetadataTextFilter(streaming, {
      preserveBoundaryWhitespace: true,
      // The terminal event must not republish a block the stream already withheld.
      withholdUnclosedActiveMemory: true,
    }),
    ...(managedMediaUrls.length
      ? [createMediaDirectiveDisplayFilter(managedMediaUrls, Boolean(options?.final))]
      : []),
    ...(streaming ? [pendingLiveAssistantTailFilter] : []),
  ];
}

export function createLiveAssistantTextProjection(options?: {
  managedMediaUrls?: readonly string[];
  final?: boolean;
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
