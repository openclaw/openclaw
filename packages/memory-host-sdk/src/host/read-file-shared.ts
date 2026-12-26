import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { MemoryReadResult } from "./types.js";

const DEFAULT_MEMORY_READ_LINES = 120;
const DEFAULT_MEMORY_READ_MAX_CHARS = 12_000;

export type { LegacyMemoryReadResult, MemoryReadResult } from "./types.js";

function buildContinuationNotice(params: {
  nextFrom: number | undefined;
  suggestReadFallback?: boolean;
}): string {
  const base =
    typeof params.nextFrom === "number"
      ? `[More content available. Use from=${params.nextFrom} to continue.]`
      : "[More content available. Requested excerpt exceeded the default maxChars budget.]";
  const fallback = params.suggestReadFallback
    ? " If you need the full raw line, use read on the source file."
    : "";
  return `\n\n${base.slice(0, -1)}${fallback}]`;
}

function fitLinesToCharBudget(params: { lines: string[]; maxChars: number }): {
  text: string;
  includedLines: number;
  hardTruncatedSingleLine: boolean;
} {
  const { lines, maxChars } = params;
  let includedLines = 0;
  let chars = 0;
  for (const line of lines) {
    const nextChars = chars + line.length + (includedLines > 0 ? 1 : 0);
    if (includedLines > 0 && nextChars > maxChars) {
      break;
    }
    includedLines += 1;
    chars = nextChars;
  }

  return {
    text: truncateUtf16Safe(lines.slice(0, includedLines).join("\n"), maxChars),
    includedLines,
    hardTruncatedSingleLine: chars > maxChars,
  };
}

export function buildMemoryReadResultFromSlice(params: {
  selectedLines: string[];
  relPath: string;
  startLine: number;
  moreSourceLinesRemain?: boolean;
  maxChars?: number;
  suggestReadFallback?: boolean;
}): MemoryReadResult {
  const start = resolveIntegerOption(params.startLine, 1, { min: 1 });
  const fitted = fitLinesToCharBudget({
    lines: params.selectedLines,
    maxChars: resolveIntegerOption(params.maxChars, DEFAULT_MEMORY_READ_MAX_CHARS, { min: 1 }),
  });
  const moreSourceLinesRemain = params.moreSourceLinesRemain ?? false;
  const charCapTruncated =
    fitted.hardTruncatedSingleLine || fitted.includedLines < params.selectedLines.length;
  const nextFrom =
    !fitted.hardTruncatedSingleLine &&
    (moreSourceLinesRemain || fitted.includedLines < params.selectedLines.length)
      ? start + fitted.includedLines
      : undefined;
  const truncated = charCapTruncated || moreSourceLinesRemain;
  const text =
    truncated && (fitted.text || fitted.hardTruncatedSingleLine)
      ? `${fitted.text}${buildContinuationNotice({
          nextFrom,
          suggestReadFallback: fitted.hardTruncatedSingleLine && params.suggestReadFallback,
        })}`
      : fitted.text;
  return {
    status: "ok",
    text,
    path: params.relPath,
    from: start,
    lines: fitted.includedLines,
    ...(truncated ? { truncated: true } : {}),
    ...(typeof nextFrom === "number" ? { nextFrom } : {}),
  };
}

export function buildMemoryReadResult(params: {
  content: string | Buffer;
  relPath: string;
  from?: number;
  lines?: number;
  defaultLines?: number;
  maxChars?: number;
  suggestReadFallback?: boolean;
}): MemoryReadResult {
  const { content } = params;
  const start = resolveIntegerOption(params.from, 1, { min: 1 });
  const requestedCount = resolveIntegerOption(
    params.lines ?? params.defaultLines,
    DEFAULT_MEMORY_READ_LINES,
    { min: 1 },
  );
  const maxChars = resolveIntegerOption(params.maxChars, DEFAULT_MEMORY_READ_MAX_CHARS, { min: 1 });
  const selectedLines: string[] = [];
  let offset = 0;
  let chars = 0;
  for (let line = 1; offset < content.length; line += 1) {
    // Buffer.indexOf clamps the starting offset at 2 GiB minus one.
    const newline =
      typeof content === "string"
        ? content.indexOf("\n", offset)
        : Uint8Array.prototype.indexOf.call(content, 0x0a, offset);
    const end = newline < 0 ? content.length : newline;
    if (line >= start) {
      // Each UTF-16 unit takes at most three UTF-8 bytes. Keep one extra unit to detect truncation.
      const value =
        typeof content === "string"
          ? content.slice(offset, Math.min(end, offset + maxChars + 1))
          : content.toString("utf8", offset, Math.min(end, offset + (maxChars + 1) * 3));
      chars += value.length + (selectedLines.length > 0 ? 1 : 0);
      selectedLines.push(value);
    }
    offset = newline < 0 ? end : end + 1;
    if (selectedLines.length >= requestedCount || chars >= maxChars) {
      break;
    }
  }
  const moreSourceLinesRemain = offset < content.length;
  return buildMemoryReadResultFromSlice({
    selectedLines,
    relPath: params.relPath,
    startLine: start,
    moreSourceLinesRemain,
    maxChars: params.maxChars,
    suggestReadFallback: params.suggestReadFallback,
  });
}
