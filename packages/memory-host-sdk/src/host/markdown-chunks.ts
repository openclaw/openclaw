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

// Persisted with index metadata so boundary changes rebuild unchanged files.
// 8: managed dreaming fences are blanked before chunking, so indexes written
// at 7 (heading-only chunk fix) still hold fenced chunks and must rebuild.
export const MEMORY_CHUNKING_VERSION = 8;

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

const WORD_BREAK = /[^\p{L}\p{N}\p{M}_]/u;

function isWordBreak(codePoint: number | undefined): boolean {
  return codePoint === undefined || WORD_BREAK.test(String.fromCodePoint(codePoint));
}

function codePointBefore(text: string, index: number): number | undefined {
  const previous = text.codePointAt(index - 2);
  return previous !== undefined && previous > 0xffff ? previous : text.codePointAt(index - 1);
}

function takeLinePiece(rest: string, budget: number): { text: string; chars: number } {
  const window = truncateUtf16Safe(rest, budget);
  const windowChars = estimateStringChars(window);
  if (window.length === rest.length && windowChars <= budget) {
    return { text: rest, chars: windowChars };
  }
  let end = 0;
  let chars = 0;
  let breakEnd = 0;
  let breakChars = 0;
  for (const character of window) {
    const size = estimateStringChars(character);
    if (end > 0 && chars + size > budget) {
      break;
    }
    end += character.length;
    chars += size;
    if (WORD_BREAK.test(character)) {
      breakEnd = end;
      breakChars = chars;
    }
  }
  return breakEnd * 2 >= end && !isWordBreak(rest.codePointAt(end))
    ? { text: rest.slice(0, breakEnd), chars: breakChars }
    : { text: rest.slice(0, end), chars };
}

export function createMarkdownChunker(
  chunking: { tokens: number; overlap: number },
  onChunk: (chunk: MemoryChunk) => void,
) {
  const maxChars = Math.max(32, chunking.tokens * CHARS_PER_TOKEN_ESTIMATE);
  const overlapChars = Math.max(0, chunking.overlap * CHARS_PER_TOKEN_ESTIMATE);
  const continuationChars = Math.max(Math.ceil(maxChars / 2), maxChars - overlapChars);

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

  const carryOverlap = (window: number, lineNo: number) => {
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
        let tail =
          kept.length === 0 || kept[0]?.lineNo === entry.lineNo
            ? takeTailByEstimatedChars(entry.line, remaining - 1)
            : "";
        if (entry.lineNo === lineNo) {
          const boundary = WORD_BREAK.exec(tail);
          if (
            boundary &&
            !isWordBreak(codePointBefore(entry.line, entry.line.length - tail.length))
          ) {
            tail = tail.slice(boundary.index + boundary[0].length);
          }
        }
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
      carryOverlap(Math.min(overlapChars, Math.max(0, maxChars - lineSize)), lineNo);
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
          const piece = takeLinePiece(
            line.slice(start),
            current.at(-1)?.lineNo === lineNo ? continuationChars : maxChars,
          );
          appendSegment(piece.text, lineNo, piece.chars);
          start += piece.text.length;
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
