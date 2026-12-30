import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  consumeLineBreak,
  skipHorizontalWhitespace,
} from "../../../packages/tool-call-repair/src/grammar.js";
import { findCodeRegions, isInsideCode } from "./code-regions.js";
import { boundedEvictionText, compactJsonPrefix } from "./eviction-prefix.js";
import type { TextProjectionEvictionPrefix } from "./text-projection-types.js";
import {
  createTextProjector,
  trimTextFilter,
  type TextProjector,
  trimTextPreservingCode,
  type TextFilter,
} from "./text-projection.js";

function consumeJsonish(input: string, start: number): number | null {
  let index = start;
  while (index < input.length && /[ \t\r\n]/.test(input[index] ?? "")) {
    index += 1;
  }
  const opening = input[index];
  if (opening === undefined) {
    return null;
  }
  if (opening !== "{" && opening !== "[" && opening !== '"') {
    while (index < input.length && input[index] !== "\n" && input[index] !== "\r") {
      index += 1;
    }
    return index;
  }

  let depth = opening === '"' ? 0 : 1;
  let inString = opening === '"';
  let escaped = false;
  for (index += 1; index < input.length; index += 1) {
    const char = input[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
    } else if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
    }
    if (!inString && depth === 0) {
      return index + 1;
    }
  }
  return null;
}

type DowngradedToolCallScan = {
  text: string;
  pending: boolean;
};

const DOWNGRADED_HEADERS = ["[tool call:", "[tool result", "[historical context:"] as const;

function boundedDowngradedPrefix(
  text: string,
  start: number,
): TextProjectionEvictionPrefix | undefined {
  const prefix = boundedEvictionText(text, start);
  return prefix ? { prefix, order: start } : undefined;
}

function partialDowngradedHeader(text: string): string | undefined {
  const bracket = text.lastIndexOf("[");
  if (bracket < 0 || text.indexOf("]", bracket) >= 0) {
    return undefined;
  }
  const tail = text.slice(bracket).toLowerCase().trimEnd();
  if (!DOWNGRADED_HEADERS.some((header) => header.startsWith(tail) || tail.startsWith(header))) {
    return undefined;
  }
  return boundedEvictionText(text, bracket);
}

function downgradedToolCallEvictionPrefix(text: string): TextProjectionEvictionPrefix | undefined {
  const partial = partialDowngradedHeader(text);
  if (partial) {
    return { prefix: partial, order: Math.max(0, text.lastIndexOf("[")) };
  }
  const codeRegions = findCodeRegions(text);
  let start = -1;
  let headerEnd = -1;
  for (const match of text.matchAll(/\[Tool Call:[^\]]*\]/gi)) {
    if (!isInsideCode(match.index, codeRegions)) {
      start = match.index;
      headerEnd = match.index + match[0].length;
    }
  }
  if (start < 0) {
    return undefined;
  }
  let cursor = headerEnd;
  while (cursor < text.length && /[ \t\r\n]/u.test(text[cursor] ?? "")) {
    cursor += 1;
  }
  if (normalizeLowercaseStringOrEmpty(text.slice(cursor, cursor + 9)) === "arguments") {
    cursor += 9;
    cursor = skipHorizontalWhitespace(text, cursor);
    if (text[cursor] === ":") {
      cursor += 1;
    }
    cursor = skipHorizontalWhitespace(text, cursor);
  }
  if (text[cursor] === "{" || text[cursor] === "[" || text[cursor] === '"') {
    if (consumeJsonish(text, cursor) !== null) {
      return undefined;
    }
    const compact = compactJsonPrefix(text, cursor);
    return { prefix: (text.slice(start, cursor) + compact).slice(0, 512), order: start };
  }
  // A complete non-arguments header is safe to drop by itself. Keep it as an anchor
  // only when the evicted tail could still be the start of an arguments payload.
  return cursor >= text.length ? boundedDowngradedPrefix(text, start) : undefined;
}

function downgradedPatternEvictionPrefix(
  text: string,
  pattern: RegExp,
  ownsTail: boolean,
): TextProjectionEvictionPrefix | undefined {
  const partial = partialDowngradedHeader(text);
  if (partial) {
    return { prefix: partial, order: Math.max(0, text.lastIndexOf("[")) };
  }
  const codeRegions = findCodeRegions(text);
  let start = -1;
  for (const match of text.matchAll(pattern)) {
    if (!isInsideCode(match.index, codeRegions)) {
      start = match.index;
    }
  }
  if (start < 0) {
    return undefined;
  }
  const scan = scanDowngradedPattern(text, pattern, ownsTail, codeRegions);
  if (!scan.pending) {
    return undefined;
  }
  return boundedDowngradedPrefix(text, start);
}

function scanDowngradedToolCalls(
  input: string,
  protectedRegions?: ReturnType<typeof findCodeRegions>,
): DowngradedToolCallScan {
  let codeRegions: ReturnType<typeof findCodeRegions> | undefined = protectedRegions;
  let result = "";
  let cursor = 0;
  const pendingStart = input.lastIndexOf("[");
  let pending =
    pendingStart > input.lastIndexOf("]") &&
    !isInsideCode(pendingStart, (codeRegions ??= findCodeRegions(input)));
  for (const match of input.matchAll(/\[Tool Call:[^\]]*\]/gi)) {
    const start = match.index;
    if (start < cursor || isInsideCode(start, (codeRegions ??= findCodeRegions(input)))) {
      continue;
    }
    result += input.slice(cursor, start);
    let index = skipHorizontalWhitespace(input, start + match[0].length);
    index = skipHorizontalWhitespace(input, consumeLineBreak(input, index) ?? index);
    if (normalizeLowercaseStringOrEmpty(input.slice(index, index + 9)) === "arguments") {
      index += 9;
      if (input[index] === ":") {
        index += 1;
      }
      if (input[index] === " ") {
        index += 1;
      }
      const payloadEnd = consumeJsonish(input, index);
      if (payloadEnd === null) {
        pending = true;
      }
      index = payloadEnd ?? index;
    }
    if (!result || result.endsWith("\n") || result.endsWith("\r")) {
      index = consumeLineBreak(input, index) ?? index;
    }
    cursor = index;
    if (cursor === input.length || !input.includes("\n", cursor)) {
      pending = true;
    }
  }
  return { text: result + input.slice(cursor), pending };
}

export function stripDowngradedToolCallText(
  text: string,
  options?: { preserveTrailingWhitespace?: boolean },
): string {
  if (!text || (!/\[Tool (?:Call|Result)/i.test(text) && !/\[Historical context/i.test(text))) {
    return text;
  }
  let cleaned = text;
  for (const scan of downgradedScanners) {
    cleaned = scan(cleaned).text;
  }
  return trimTextPreservingCode(cleaned, options?.preserveTrailingWhitespace ? "start" : "both");
}

function scanDowngradedPattern(
  input: string,
  pattern: RegExp,
  ownsTail: boolean,
  protectedRegions?: ReturnType<typeof findCodeRegions>,
): DowngradedToolCallScan {
  let codeRegions = protectedRegions;
  const pendingStart = input.lastIndexOf("[");
  let pending =
    pendingStart > input.lastIndexOf("]") &&
    !isInsideCode(pendingStart, (codeRegions ??= findCodeRegions(input)));
  const text = input.replace(pattern, (match, offset: number) => {
    if (isInsideCode(offset, (codeRegions ??= findCodeRegions(input)))) {
      return match;
    }
    pending ||=
      offset + match.length === input.length ||
      (ownsTail && !input.slice(offset + match.length).includes("[Tool "));
    return "";
  });
  return { text, pending };
}

const downgradedScanners: Array<
  (text: string, regions?: ReturnType<typeof findCodeRegions>) => DowngradedToolCallScan
> = [
  scanDowngradedToolCalls,
  (text, regions) =>
    scanDowngradedPattern(
      text,
      /\[Tool Result for ID[^\]]*\]\n?[\s\S]*?(?=\n*\[Tool |\n*$)/gi,
      true,
      regions,
    ),
  (text, regions) =>
    scanDowngradedPattern(text, /\[Historical context:[^\]]*\]\n?/gi, false, regions),
];

export function downgradedToolCallTextFilter(options?: {
  preserveTrailingWhitespace?: boolean;
}): TextFilter {
  const activationTokens = ["[Tool Call", "[Tool Result", "[Historical context"] as const;
  return {
    transform: (text) => stripDowngradedToolCallText(text, options),
    create() {
      let tail = "";
      let latestText = "";
      let project: TextProjector | undefined;
      const projector: TextProjector = (input, sourceIsAppend = false) => {
        latestText = input.text;
        if (!project) {
          const probe = tail + (input.delta ?? input.text);
          tail = probe.slice(-20);
          if (!/\[Tool (?:Call|Result)|\[Historical context/i.test(probe)) {
            return input;
          }
          project = createTextProjector([
            ...downgradedScanners.map((scan, index): TextFilter => ({
              activationTokens,
              evictionPrefix: (text) =>
                index === 0
                  ? downgradedToolCallEvictionPrefix(text)
                  : downgradedPatternEvictionPrefix(
                      text,
                      index === 1
                        ? /\[Tool Result for ID[^\]]*\]\n?[\s\S]*?(?=\n*\[Tool |\n*$)/gi
                        : /\[Historical context:[^\]]*\]\n?/gi,
                      index === 1,
                    ),
              transform: (text) => scan(text).text,
              checkpoint(text, boundary, context) {
                const regions = context.codeRegions();
                const result = scan(text, regions);
                const prefix = scan(text.slice(0, boundary), regions);
                const retainStart = result.pending || prefix.pending ? 0 : boundary;
                return {
                  text: result.text,
                  retainStart,
                  retainedOutputStart: retainStart ? prefix.text.length : 0,
                };
              },
            })),
            trimTextFilter(options?.preserveTrailingWhitespace ? "start" : "both", {
              preserveCodeIndentation: true,
            }),
          ]);
          return project({ ...input, delta: null }, false);
        }
        return project(input, sourceIsAppend);
      };
      projector.getEvictionPrefix = () =>
        project?.getEvictionPrefix?.() ?? downgradedToolCallEvictionPrefix(latestText);
      return projector;
    },
  };
}
