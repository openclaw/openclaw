import {
  createPlainTextToolCallBraceProbe,
  projectPlainTextToolCallBlocks,
  scanPlainTextToolCall,
} from "../../../packages/tool-call-repair/src/payload.js";
import { escapeRegExp } from "../regexp.js";
import {
  scanMinimaxToolCallXml,
  stripMinimaxToolCallXml,
  scanRelevantMemoriesTags,
  stripAssistantInternalTraceLines,
  stripLegacyBracketToolCallBlocks,
  scanLegacyBracketToolCallBlocks,
  plainToolCallTransform,
  stripInvisibleAssistantText,
  traceLineHeads,
  INTERNAL_TRACE_LINE_RE,
} from "./assistant-text-transforms.js";
import {
  canReuseMarkdownOwnershipForAppend,
  findCodeRegions,
  findCodeOwnership,
  isInsideCode,
  isInsideSettledBlockCode,
  projectLinesOutsideCode,
} from "./code-regions.js";
import { downgradedToolCallTextFilter } from "./downgraded-tool-call-text.js";
import { boundedEvictionText, compactJsonPrefix } from "./eviction-prefix.js";
import { orderInternalScaffoldingStages } from "./internal-scaffolding-stages.js";
import { modelSpecialTokensTextFilter } from "./model-special-tokens.js";
import { reasoningTagTextFilter } from "./reasoning-tags.js";
import type { TextProjectionEvictionPrefix } from "./text-projection-types.js";
import {
  applyTextFilters,
  createConditionalTextProjector,
  leadingEmptyLinesTextFilter,
  trimTextFilter,
  type TextFilter,
  type TextProjector,
} from "./text-projection.js";
import { toolCallXmlTextFilter } from "./tool-call-xml.js";

export { stripAssistantInternalScaffolding } from "./assistant-internal-scaffolding.js";
export { stripToolCallXmlTags, toolCallXmlTextFilter } from "./tool-call-xml.js";

export type AssistantVisibleTextSanitizerProfile =
  | "delivery"
  | "final-answer-delivery"
  | "history"
  | "internal-scaffolding"
  | "tool-progress";

/** Gateway live-chat projection keeps its profile internal to core. */
type AssistantVisibleTextInternalProfile = AssistantVisibleTextSanitizerProfile | "live-chat";

const invisibleTextFilter: TextFilter = {
  transform: stripInvisibleAssistantText,
  create: () => {
    let visible = false;
    let visibleThrough = 0;
    let trailingHighSurrogate = "";
    const projector = createConditionalTextProjector(
      () => "",
      (input) => {
        if (!visible) {
          const appended = trailingHighSurrogate + (input.delta ?? input.text);
          trailingHighSurrogate = /[\uD800-\uDBFF]$/.test(appended) ? appended.slice(-1) : "";
          visible = Boolean(
            stripInvisibleAssistantText(trailingHighSurrogate ? appended.slice(0, -1) : appended),
          );
          if (visible) {
            visibleThrough = input.text.length;
          }
        }
        return !visible;
      },
    );
    projector.canReplaceFrom = (start) => visible && start >= visibleThrough;
    return projector;
  },
};

const profileFilters = new Map<string, readonly TextFilter[]>();

type IncrementalTagScan = {
  text: string;
  suppressRawAppends?: boolean;
  rescanWhileSuppressed?: boolean;
  openEncodedEnvelope?: { start: number; openTag: string };
  incompleteEncodedStart?: number;
  openInvocation?: { start: number; tag: string; partial: boolean };
  openInvocationJsonPrefix?: string;
};

const EVICTION_ANCHOR_CHARS = 512;

function boundedEvictionPrefix(
  text: string,
  start: number,
): TextProjectionEvictionPrefix | undefined {
  if (start < 0 || start >= text.length) {
    return undefined;
  }
  return { prefix: text.slice(start, start + EVICTION_ANCHOR_CHARS), order: start };
}

function trailingPartialOpener(
  text: string,
  openers: readonly string[],
): TextProjectionEvictionPrefix | undefined {
  const maxOpenerLength = Math.max(...openers.map((opener) => opener.length));
  const lastClose = text.lastIndexOf(">");
  const tailStart = Math.max(lastClose + 1, text.length - maxOpenerLength);
  const tail = text.slice(tailStart);
  for (let offset = tail.indexOf("<"); offset !== -1; offset = tail.indexOf("<", offset + 1)) {
    const normalized = ("<" + tail.slice(offset + 1).trimStart()).toLowerCase();
    if (openers.some((opener) => opener.startsWith(normalized))) {
      return boundedEvictionPrefix(text, tailStart + offset);
    }
  }
  return undefined;
}

const MINIMAX_EVICTION_TOKENS = [
  "<invoke",
  "</invoke>",
  "<minimax:tool_call>",
  "</minimax:tool_call>",
  "<]minimax[>[<tool_call>",
  "<]minimax[>[</tool_call>",
  "]<]minimax[>[<tool_call>",
  "]<]minimax[>[</tool_call>",
] as const;

function trailingPartialToken(
  text: string,
  tokens: readonly string[],
): TextProjectionEvictionPrefix | undefined {
  const maxTokenLength = Math.max(...tokens.map((token) => token.length));
  const tailLength = Math.min(maxTokenLength - 1, text.length);
  const tail = text.slice(-tailLength).toLowerCase();
  let best: TextProjectionEvictionPrefix | undefined;
  for (const token of tokens) {
    const lowerToken = token.toLowerCase();
    const maxLength = Math.min(lowerToken.length - 1, tail.length);
    for (let length = maxLength; length > 0; length -= 1) {
      if (!tail.endsWith(lowerToken.slice(0, length))) {
        continue;
      }
      if (!best || length > best.prefix.length) {
        const start = text.length - length;
        best = { prefix: text.slice(start), order: start };
      }
      break;
    }
  }
  return best;
}

function lastIndexMatching(text: string, pattern: RegExp): number {
  let last = -1;
  for (const match of text.matchAll(pattern)) {
    last = match.index;
  }
  return last;
}

function createBoundedTagProjector(
  transform: (text: string) => string,
  shape: RegExp,
  requires?: RegExp,
  scan?: (text: string) => IncrementalTagScan,
  evictionAnchor?: (
    scan: IncrementalTagScan,
    source: string,
  ) => TextProjectionEvictionPrefix | string | undefined,
): TextProjector {
  let probeTail = "";
  let markerSeen = !requires;
  let shapeSeen = false;
  let active = false;
  let text = "";
  let suppressRawAppends = false;
  let rescanWhileSuppressed = false;
  let codeSyntax = false;
  let sourceTail = "";
  let rawSource = "";
  let ownership: ReturnType<typeof findCodeOwnership> | undefined;
  let lastScan: IncrementalTagScan = { text: "" };
  const runCanonical = (sourceText: string) => {
    const projected = scan?.(sourceText) ?? { text: transform(sourceText) };
    text = projected.text;
    suppressRawAppends = projected.suppressRawAppends ?? false;
    rescanWhileSuppressed = projected.rescanWhileSuppressed ?? false;
    lastScan = projected;
    codeSyntax ||= /[`~]|\t| {4}/u.test(sourceText);
    sourceTail = sourceText.slice(-3);
    rawSource = sourceText;
    ownership = undefined;
  };
  const observe = (source: string) => {
    const joined = (probeTail + source).toLowerCase().replace(/\s+/g, " ");
    if (requires?.test(joined)) {
      markerSeen = true;
    }
    const match = shape.exec(joined);
    if (
      (match && match.index + match[0].length < joined.length) ||
      joined.endsWith("<]minimax[>[")
    ) {
      shapeSeen = true;
    }
    probeTail = joined.slice(-32);
    active = markerSeen && shapeSeen;
  };

  const projector: TextProjector = (input, sourceIsAppend = false) => {
    const originalInput = input;
    const previousText = text;
    if (input.delta === "") {
      return text === originalInput.text ? originalInput : { text, delta: "" };
    }
    if (input.delta === null) {
      probeTail = "";
      markerSeen = !requires;
      shapeSeen = false;
      active = false;
      suppressRawAppends = false;
      rescanWhileSuppressed = false;
      lastScan = { text: "" };
      observe(input.text);
      if (!active) {
        text = input.text;
        codeSyntax = /[`~]|\t| {4}/u.test(input.text);
        sourceTail = input.text.slice(-3);
        rawSource = input.text;
        ownership = undefined;
        return text === originalInput.text ? originalInput : { text, delta: null };
      }
      runCanonical(input.text);
      return { text, delta: null };
    }
    if (!active) {
      observe(input.delta);
      if (!active) {
        text = input.text;
        rawSource = input.text;
        ownership = undefined;
        return text === originalInput.text ? originalInput : input;
      }
      runCanonical(input.text);
    } else {
      const codeChanged =
        /[`~]|\t| {4}/u.test(sourceTail + input.delta) ||
        (codeSyntax && /[\x5b\x5d()<>"'\\]/u.test(input.delta));
      codeSyntax ||= /[`~]|\t| {4}/u.test(sourceTail + input.delta);
      const sourceChanged =
        !sourceIsAppend || input.text.length !== rawSource.length + input.delta.length;
      const ownershipChanged =
        sourceChanged ||
        !canReuseMarkdownOwnershipForAppend(rawSource, input.delta) ||
        (codeSyntax &&
          !canReuseMarkdownOwnershipForAppend(
            rawSource,
            input.delta,
            (ownership ??= findCodeOwnership(rawSource)),
          ));
      if (
        rescanWhileSuppressed ||
        input.delta.includes("<") ||
        input.delta.includes(">") ||
        codeChanged ||
        ownershipChanged
      ) {
        runCanonical(input.text);
      } else if (!suppressRawAppends) {
        text += input.delta;
        rawSource = input.text;
        sourceTail = input.text.slice(-3);
        return text === originalInput.text ? originalInput : { text, delta: input.delta };
      } else {
        rawSource = input.text;
        sourceTail = input.text.slice(-3);
        return text === originalInput.text ? originalInput : { text, delta: "" };
      }
    }
    if (text.startsWith(previousText)) {
      const nextDelta = text.slice(previousText.length);
      return text === originalInput.text && nextDelta === originalInput.delta
        ? originalInput
        : { text, delta: nextDelta };
    }
    return { text, delta: null };
  };
  projector.getEvictionPrefix = () => evictionAnchor?.(lastScan, rawSource);
  return projector;
}
const memoriesShape = /<\s*\/?\s*relevant[-_]memories\b/;
const memoriesTextFilter: TextFilter = {
  transform: (text) => scanRelevantMemoriesTags(text).text,
  create: () =>
    createBoundedTagProjector(
      (text) => scanRelevantMemoriesTags(text).text,
      memoriesShape,
      undefined,
      (source) => {
        const scanned = scanRelevantMemoriesTags(source);
        return { text: scanned.text, suppressRawAppends: scanned.inMemoryBlock };
      },
      (scanned, source) => {
        if (scanned.suppressRawAppends) {
          return {
            prefix: "<relevant-memories>\n",
            order: Math.max(0, lastIndexMatching(source, /<\s*relevant[-_]memories\b/giu)),
          };
        }
        return trailingPartialOpener(source, ["<relevant-memories>", "<relevant_memories>"]);
      },
    ),
};

export function assistantVisibleTextFilters(
  profile: AssistantVisibleTextInternalProfile,
  streaming = false,
  options?: { preserveTrailingWhitespace?: boolean },
): readonly TextFilter[] {
  const key = `${profile}:${streaming}:${Boolean(options?.preserveTrailingWhitespace)}`;
  const cached = profileFilters.get(key);
  if (cached) {
    return cached;
  }
  const preserve = profile === "internal-scaffolding";
  const preserveCodeIndentation =
    profile === "delivery" || profile === "final-answer-delivery" || profile === "live-chat";
  const trim =
    preserve || profile === "history" || profile === "live-chat"
      ? "none"
      : options?.preserveTrailingWhitespace
        ? "start"
        : "both";
  const leadingDelivery = profile === "final-answer-delivery" || profile === "live-chat";
  const reasoning = reasoningTagTextFilter({
    mode: preserve ? "preserve" : "strict",
    scope: leadingDelivery ? "leading" : "all",
    recoverUnclosed: !streaming,
  });
  if (preserve) {
    const filters = orderInternalScaffoldingStages<TextFilter>({
      reasoning,
      modelTokens: modelSpecialTokensTextFilter,
      memories: memoriesTextFilter,
      xml: toolCallXmlTextFilter({}, streaming),
      trace: assistantTraceTextFilter,
      legacy: legacyBracketToolCallTextFilter,
      plain: plainToolCallTextFilter,
      leading: leadingEmptyLinesTextFilter,
      invisible: invisibleTextFilter,
    });
    profileFilters.set(key, filters);
    return filters;
  }
  const filters: TextFilter[] = [
    minimaxToolCallTextFilter(streaming),
    modelSpecialTokensTextFilter,
    memoriesTextFilter,
    toolCallXmlTextFilter(
      {
        stripFunctionCallsXmlPayloads: profile === "tool-progress",
        stripFunctionResponseAfterPluralToolCalls: profile === "delivery" || leadingDelivery,
      },
      streaming,
    ),
    ...(profile === "tool-progress" || profile === "live-chat" ? [] : [assistantTraceTextFilter]),
    legacyBracketToolCallTextFilter,
    plainToolCallTextFilter,
    downgradedToolCallTextFilter(options),
  ];
  filters.push(reasoning);
  filters.push(trimTextFilter(trim, { preserveCodeIndentation }));
  if (profile !== "live-chat") {
    filters.push(invisibleTextFilter);
  }
  profileFilters.set(key, filters);
  return filters;
}

const encodedMinimaxBoundary = escapeRegExp("<]minimax[>[");
const encodedMinimaxOpen = escapeRegExp("<]minimax[>[<tool_call>");
const minimaxShape = new RegExp(`<invoke\\b|<\\/?minimax:tool_call|${encodedMinimaxBoundary}`);
const minimaxRequires = new RegExp(
  `minimax:tool_call|${encodedMinimaxBoundary}|${encodedMinimaxOpen}`,
);
export function minimaxToolCallTextFilter(streaming = false): TextFilter {
  const transform = (text: string) =>
    stripMinimaxToolCallXml(text, { recoverUnclosed: !streaming });
  return {
    transform,
    create: () =>
      createBoundedTagProjector(
        transform,
        minimaxShape,
        minimaxRequires,
        (source) => {
          const scanned = scanMinimaxToolCallXml(source, { recoverUnclosed: !streaming });
          return {
            text: scanned.text,
            suppressRawAppends: scanned.pending,
            rescanWhileSuppressed: scanned.rescanWhileSuppressed,
            openEncodedEnvelope: scanned.openEncodedEnvelope,
            incompleteEncodedStart: scanned.incompleteEncodedStart,
            openInvocation: scanned.openInvocation,
            openInvocationJsonPrefix: scanned.openInvocationJsonPrefix,
          };
        },
        (scanned, source) => {
          const trailingToken = trailingPartialToken(source, MINIMAX_EVICTION_TOKENS);
          const partialSuffix = trailingToken?.prefix ?? "";
          if (scanned.openEncodedEnvelope) {
            return {
              prefix:
                scanned.openEncodedEnvelope.openTag +
                (scanned.openInvocation?.tag ?? "") +
                (scanned.openInvocationJsonPrefix ?? "") +
                partialSuffix,
              order: scanned.openEncodedEnvelope.start,
            };
          }
          if (scanned.incompleteEncodedStart !== undefined) {
            return boundedEvictionPrefix(source, scanned.incompleteEncodedStart);
          }
          if (scanned.openInvocation) {
            return {
              prefix:
                `<minimax:tool_call>\n${scanned.openInvocation.tag}` +
                (scanned.openInvocationJsonPrefix ?? "") +
                partialSuffix,
              order: Math.max(0, scanned.openInvocation.start),
            };
          }
          if (!scanned.suppressRawAppends && !scanned.rescanWhileSuppressed) {
            const marker = Math.max(
              source.lastIndexOf("<minimax:tool_call"),
              source.lastIndexOf("<]minimax[>"),
            );
            if (marker >= 0 && source.slice(marker).length <= EVICTION_ANCHOR_CHARS) {
              return boundedEvictionPrefix(source, marker);
            }
            return trailingPartialOpener(source, [
              "<minimax:tool_call",
              "<invoke",
              "<]minimax[>[<tool_call",
              "<]minimax[>[",
            ]);
          }
          return { prefix: '<minimax:tool_call>\n<invoke name="unknown">', order: 0 };
        },
      ),
  };
}

function legacyBracketEvictionPrefix(source: string): TextProjectionEvictionPrefix | undefined {
  const codeRegions = findCodeRegions(source);
  const scanned = scanLegacyBracketToolCallBlocks(source, codeRegions);
  if (!scanned.pending) {
    return undefined;
  }
  let openStart = -1;
  for (const match of source.matchAll(/\[\s*(TOOL_CALL|TOOL_RESULT)\s*\]/giu)) {
    if (isInsideCode(match.index, codeRegions)) {
      continue;
    }
    const close =
      match[1]?.toUpperCase() === "RESULT"
        ? /\[\s*\/\s*TOOL_RESULT\s*\]/giu
        : /\[\s*\/\s*TOOL_CALL\s*\]/giu;
    close.lastIndex = match.index + match[0].length;
    let closed = false;
    for (let found = close.exec(source); found; found = close.exec(source)) {
      if (!isInsideCode(found.index, codeRegions)) {
        closed = true;
        break;
      }
    }
    if (!closed) {
      openStart = match.index;
    }
  }
  if (openStart >= 0) {
    return boundedEvictionPrefix(source, openStart);
  }
  const bracket = source.lastIndexOf("[");
  if (bracket >= 0 && bracket > source.lastIndexOf("]") && !isInsideCode(bracket, codeRegions)) {
    const tail = source.slice(bracket).replace(/\s+/gu, "").toUpperCase();
    if (["[TOOL_CALL]", "[TOOL_RESULT]"].some((header) => header.startsWith(tail))) {
      return boundedEvictionPrefix(source, bracket);
    }
  }
  return undefined;
}

export const legacyBracketToolCallTextFilter: TextFilter = {
  transform: stripLegacyBracketToolCallBlocks,
  activationTokens: ["TOOL_CALL", "TOOL_RESULT"],
  evictionPrefix: legacyBracketEvictionPrefix,
  checkpoint(text, boundary, context) {
    const regions = context.codeRegions();
    const scan = scanLegacyBracketToolCallBlocks(text, regions);
    const prefix = scanLegacyBracketToolCallBlocks(text.slice(0, boundary), regions);
    const retainStart = scan.pending || prefix.pending ? 0 : boundary;
    return {
      text: scan.text,
      retainStart,
      retainedOutputStart: retainStart ? prefix.text.length : 0,
    };
  },
};

export const assistantTraceTextFilter: TextFilter = {
  transform: stripAssistantInternalTraceLines,
  create() {
    let active = false;
    const resetLine = () => traceLineHeads.map((parts) => ({ parts, part: 0, offset: 0 }));
    let candidates = resetLine();
    return createConditionalTextProjector(
      stripAssistantInternalTraceLines,
      (input) => {
        if (active) {
          return true;
        }
        const appended = input.delta ?? input.text;
        for (let at = 0; at < appended.length; at++) {
          const char = appended.charAt(at).toLowerCase();
          if (char === "\n") {
            candidates = resetLine();
            continue;
          }
          const whitespace = /\s/.test(char);
          candidates = candidates.filter((candidate) => {
            if (candidate.offset === 0 && whitespace) {
              return true;
            }
            if (candidate.parts[candidate.part]?.charAt(candidate.offset) !== char) {
              return false;
            }
            candidate.offset++;
            if (candidate.offset === candidate.parts[candidate.part]?.length) {
              candidate.part++;
              candidate.offset = 0;
              active ||= candidate.part === candidate.parts.length;
            }
            return true;
          });
          if (active) {
            return true;
          }
          if (candidates.length === 0) {
            const newline = appended.indexOf("\n", at + 1);
            if (newline === -1) {
              break;
            }
            at = newline - 1;
          }
        }
        return false;
      },
      (text, retainStart) =>
        projectLinesOutsideCode(
          text,
          (line) => INTERNAL_TRACE_LINE_RE.test(line.trim()),
          retainStart,
        ),
    );
  },
};

const plainToolCallActivationTokens = ["<parameter=", "<function=", "to="] as const;
const PLAIN_TOOL_CALL_LINE_START =
  /(?:^|[\r\n])[^\S\r\n]*(?:\[(?:tool:)?[A-Za-z0-9_-]+\]|<(?:parameter|function)=|(?:<\|channel\|>)?(?:commentary|analysis|final)[^\S\r\n]+to=)/gi;

function plainToolCallEvictionPrefix(source: string): TextProjectionEvictionPrefix | undefined {
  const codeRegions = findCodeRegions(source);
  let match: RegExpExecArray | undefined;
  for (const candidate of source.matchAll(PLAIN_TOOL_CALL_LINE_START)) {
    const relative = candidate[0].search(/[^\r\n]/u);
    match = candidate;
    if (isInsideCode(candidate.index + Math.max(1, relative), codeRegions)) {
      match = undefined;
    }
  }
  if (match) {
    const start = match.index + Math.max(1, match[0].search(/[^\r\n]/u));
    const scan = scanPlainTextToolCall(source, start);
    if (scan.kind === "prefix") {
      if (scan.payloadStart !== undefined) {
        const payload = source[scan.payloadStart];
        const header = source.slice(start, scan.payloadStart);
        const compact =
          payload === "{" || payload === "[" || payload === '"'
            ? compactJsonPrefix(source, scan.payloadStart)
            : "";
        const prefix = boundedEvictionText(header + compact, 0);
        if (prefix) {
          return { prefix, order: start };
        }
      }
      const prefix = boundedEvictionText(source, start);
      return prefix ? { prefix, order: start } : undefined;
    }
  }
  const lineStart = Math.max(source.lastIndexOf("\n"), source.lastIndexOf("\r")) + 1;
  const tail = source.slice(lineStart).trimStart().toLowerCase();
  if (!tail) {
    return undefined;
  }
  const harmony = [
    "<|channel|>",
    "<|channel|>commentary",
    "<|channel|>analysis",
    "<|channel|>final",
  ];
  const possible =
    tail === "[" ||
    tail.startsWith("[tool:") ||
    (tail.startsWith("[") && /^\[?[a-z0-9_-]*$/u.test(tail)) ||
    "<parameter=".startsWith(tail) ||
    "<function=".startsWith(tail) ||
    ["commentary", "analysis", "final"].some(
      (channel) =>
        channel.startsWith(tail) ||
        (channel + " to=").startsWith(tail) ||
        tail.startsWith(channel + " to="),
    ) ||
    harmony.some((prefix) => prefix.startsWith(tail) || tail.startsWith(prefix));
  if (!possible) {
    return undefined;
  }
  const prefix = boundedEvictionText(source, lineStart);
  return prefix ? { prefix, order: lineStart } : undefined;
}

function createPlainToolCallTextProjector(preview = false) {
  const checkpoint: NonNullable<TextFilter["checkpoint"]> = (text, settleBefore, context) =>
    projectPlainTextToolCallBlocks(text, {
      resolveProtectedRanges: context.codeRegions,
      settleBefore,
      preview,
      isProtectionSettled: (offset) =>
        offset < settleBefore || isInsideSettledBlockCode(offset, text, context.codeRegions()),
    });
  const activation = new RegExp(plainToolCallActivationTokens.map(escapeRegExp).join("|"), "i");
  const overlap = Math.max(...plainToolCallActivationTokens.map((token) => token.length - 1));
  const braceProbe = createPlainTextToolCallBraceProbe(preview);
  let active = false;
  let tail = "";
  return createConditionalTextProjector(
    plainToolCallTransform,
    (input) => {
      if (!active) {
        const appended = tail + (input.delta ?? input.text);
        active = activation.test(appended) || braceProbe(input.delta ?? input.text);
        tail = !active && overlap ? appended.slice(-overlap) : "";
      }
      return active;
    },
    checkpoint,
    (input) => plainToolCallEvictionPrefix(input.text),
  );
}

export const plainToolCallTextFilter: TextFilter = {
  transform: plainToolCallTransform,
  create: createPlainToolCallTextProjector,
};

/** Channel previews share the call grammar, but cannot expose its provisional tail. */
export const plainToolCallPreviewTextFilter: TextFilter = {
  transform: plainToolCallTransform,
  create: () => createPlainToolCallTextProjector(true),
};

/**
 * Settlement of a plain-text tool-call candidate at the end of visible text. Streaming may
 * publish that tail and retract it later through a replacement, but block replies
 * (already-delivered chat messages) cannot be retracted, so their drain waits until the
 * candidate settles.
 */
export function hasUnsettledPlainTextToolCall(text: string): boolean {
  if (!text) {
    return false;
  }
  const projected = projectPlainTextToolCallBlocks(text, {
    resolveProtectedRanges: findCodeRegions,
  });
  return projected.unsettled;
}

export function sanitizeAssistantVisibleTextWithProfile(
  text: string,
  profile: AssistantVisibleTextSanitizerProfile = "delivery",
  streaming = false,
): string {
  return applyTextFilters(text, assistantVisibleTextFilters(profile, streaming));
}

/**
 * Canonical user-visible assistant text sanitizer for delivery and history
 * extraction paths. Keeps prose, removes internal scaffolding.
 */
export function sanitizeAssistantVisibleText(text: string): string {
  return sanitizeAssistantVisibleTextWithProfile(text, "delivery");
}

/**
 * Backwards-compatible trim wrapper.
 * Prefer sanitizeAssistantVisibleTextWithProfile for new call sites.
 */
export function sanitizeAssistantVisibleTextWithOptions(
  text: string,
  options?: { trim?: "none" | "both" },
): string {
  const profile = options?.trim === "none" ? "history" : "delivery";
  return sanitizeAssistantVisibleTextWithProfile(text, profile);
}
