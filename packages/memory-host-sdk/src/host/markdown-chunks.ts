import {
  CHARS_PER_TOKEN_ESTIMATE,
  estimateStringChars,
} from "@openclaw/normalization-core/cjk-chars";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { EmbeddingInput } from "./embedding-inputs.js";
import type { MemoryEntryProvenance } from "./types.js";

export type MemoryChunk = {
  startLine: number;
  endLine: number;
  entryStartLine?: number;
  entryEndLine?: number;
  text: string;
  hash: string;
  embeddingInput?: EmbeddingInput;
  provenance?: MemoryEntryProvenance;
};

export const MEMORY_CHUNKING_VERSION = 7;

type CuratedMarkdownEntry = {
  startLine: number;
  endLine: number;
  text: string;
  kind: "entry" | "section";
};

function curatedMarkdownEntryKind(line: string): CuratedMarkdownEntry["kind"] | undefined {
  return line.startsWith("- ") ? "entry" : /^#{1,6}(?:\s|$)/u.test(line) ? "section" : undefined;
}

function* curatedMarkdownEntrySpans(lines: string[]) {
  let startLine = 1;
  let kind: CuratedMarkdownEntry["kind"] = lines[0]?.startsWith("- ") ? "entry" : "section";
  for (let index = 1; index < lines.length; index += 1) {
    const nextKind = curatedMarkdownEntryKind(lines[index] ?? "");
    if (nextKind) {
      yield { startLine, endLine: index, kind };
      startLine = index + 1;
      kind = nextKind;
    }
  }
  yield { startLine, endLine: lines.length, kind };
}

export function splitCuratedMarkdownEntries(content: string): CuratedMarkdownEntry[] {
  const lines = content.split("\n");
  return Array.from(curatedMarkdownEntrySpans(lines), ({ startLine, endLine, kind }) => ({
    startLine,
    endLine,
    text: lines.slice(startLine - 1, endLine).join("\n"),
    kind,
  }));
}

function takeTailByEstimatedChars(text: string, budget: number): string {
  let acc = 0;
  let start = text.length;
  while (start > 0) {
    const previous = start - ((text.codePointAt(start - 2) ?? 0) > 0xffff ? 2 : 1);
    acc += estimateStringChars(text.slice(previous, start));
    if (!(acc <= budget)) {
      break;
    }
    start = previous;
  }
  return text.slice(start);
}

const WORD_CHARACTER = /[\p{L}\p{N}\p{M}]/u;

function isWordCodePoint(codePoint: number | undefined): boolean {
  return codePoint !== undefined && WORD_CHARACTER.test(String.fromCodePoint(codePoint));
}

function splitsWord(text: string, index: number): boolean {
  const previous = text.charCodeAt(index - 1);
  const next = text.charCodeAt(index);
  if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    return true;
  }
  const previousStart =
    previous >= 0xdc00 && previous <= 0xdfff && index >= 2 ? index - 2 : index - 1;
  return (
    isWordCodePoint(text.codePointAt(previousStart)) && isWordCodePoint(text.codePointAt(index))
  );
}

function endBeforeSplitWord(text: string, start: number, end: number): number {
  if (end >= text.length || !splitsWord(text, end)) {
    return end;
  }
  for (let index = end - 1; index > start + (end - start) / 2; index -= 1) {
    if (!splitsWord(text, index)) {
      return index;
    }
  }
  return end;
}

export function createMarkdownChunker(
  chunking: { tokens: number; overlap: number },
  onChunk: (chunk: MemoryChunk) => void,
) {
  const maxChars = Math.max(32, chunking.tokens * CHARS_PER_TOKEN_ESTIMATE);
  const overlapChars = Math.max(0, chunking.overlap * CHARS_PER_TOKEN_ESTIMATE);

  let current: Array<{ line: string; lineNo: number }> = [];
  let currentChars = 0;
  let pendingLine = "";

  const flush = () => {
    const firstEntry = current[0];
    const lastEntry = current[current.length - 1];
    if (!firstEntry || !lastEntry) {
      return;
    }
    let text = firstEntry.line;
    for (let i = 1; i < current.length; i += 1) {
      const entry = current[i];
      if (entry) {
        text += (entry.lineNo === current[i - 1]?.lineNo ? "" : "\n") + entry.line;
      }
    }
    const startLine = firstEntry.lineNo;
    const endLine = lastEntry.lineNo;
    onChunk({
      startLine,
      endLine,
      text,
      hash: sha256Hex(text),
      embeddingInput: { text },
    });
  };

  const carryOverlap = (window: number) => {
    if (window <= 0 || current.length === 0) {
      current = [];
      currentChars = 0;
      return;
    }
    let acc = 0;
    const kept: Array<{ line: string; lineNo: number }> = [];
    for (let i = current.length - 1; i >= 0; i -= 1) {
      const entry = current[i];
      if (!entry) {
        continue;
      }
      const entrySize = estimateStringChars(entry.line) + 1;
      const remaining = window - acc;
      if (entrySize > remaining) {
        const tail = kept.length === 0 ? takeTailByEstimatedChars(entry.line, remaining - 1) : "";
        if (tail.length > 0) {
          kept.unshift({ line: tail, lineNo: entry.lineNo });
          acc += estimateStringChars(tail) + 1;
        }
        break;
      }
      acc += entrySize;
      kept.unshift(entry);
      if (acc >= window) {
        break;
      }
    }
    current = kept;
    currentChars = acc;
  };

  const appendSegment = (segment: string, lineNo: number, chars: number) => {
    const lineSize = chars + 1;
    if (currentChars + lineSize > maxChars && current.length > 0) {
      flush();
      carryOverlap(Math.min(overlapChars, Math.max(0, maxChars - lineSize)));
    }
    current.push({ line: segment, lineNo });
    currentChars += lineSize;
  };

  return {
    appendLine(part: string, lineNo: number, endOfLine = true) {
      const line = pendingLine + part;
      pendingLine = "";
      if (line.length === 0 && endOfLine) {
        appendSegment("", lineNo, 0);
      } else {
        for (let start = 0; start < line.length;) {
          if (!endOfLine && line.length - start <= maxChars) {
            pendingLine = line.slice(start);
            break;
          }
          const coarse = truncateUtf16Safe(line.slice(start), maxChars);
          const windowEnd = start + coarse.length;
          let partStart = start;
          if (estimateStringChars(coarse) > maxChars) {
            let partChars = 0;
            for (let index = start; index < windowEnd;) {
              const length = (line.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
              const chars = estimateStringChars(line.slice(index, index + length));
              while (partChars + chars > maxChars) {
                const cut = endBeforeSplitWord(line, partStart, index);
                appendSegment(
                  line.slice(partStart, cut),
                  lineNo,
                  partChars - estimateStringChars(line.slice(cut, index)),
                );
                partChars = estimateStringChars(line.slice(cut, index));
                partStart = cut;
              }
              partChars += chars;
              index += length;
            }
          }
          const end = endBeforeSplitWord(line, partStart, windowEnd);
          if (
            partStart > start &&
            end === windowEnd &&
            splitsWord(line, end) &&
            !splitsWord(line, partStart)
          ) {
            start = partStart;
            continue;
          }
          const piece = line.slice(partStart, end);
          appendSegment(piece, lineNo, estimateStringChars(piece));
          start = end;
        }
      }
    },
    flush() {
      flush();
      current = [];
      currentChars = 0;
    },
  };
}

export function chunkMarkdown(
  content: string,
  chunking: { tokens: number; overlap: number; perEntry?: boolean },
): MemoryChunk[] {
  const lines = content.split("\n");
  const chunks: MemoryChunk[] = [];
  const entries = chunking.perEntry
    ? curatedMarkdownEntrySpans(lines)
    : [{ startLine: 1, endLine: lines.length, kind: "section" }];
  for (const entry of entries) {
    const chunker = createMarkdownChunker(chunking, (chunk) => {
      if (entry.kind === "entry") {
        chunk.entryStartLine = entry.startLine;
        chunk.entryEndLine = entry.endLine;
      }
      chunks.push(chunk);
    });
    for (let i = entry.startLine - 1; i < entry.endLine; i += 1) {
      chunker.appendLine(lines[i] ?? "", i + 1);
    }
    chunker.flush();
  }
  return chunks;
}

export function remapChunkLines(chunks: MemoryChunk[], lineMap: number[] | undefined): void {
  if (!lineMap || lineMap.length === 0) {
    return;
  }
  for (const chunk of chunks) {
    chunk.startLine = lineMap[chunk.startLine - 1] ?? chunk.startLine;
    chunk.endLine = lineMap[chunk.endLine - 1] ?? chunk.endLine;
  }
}
