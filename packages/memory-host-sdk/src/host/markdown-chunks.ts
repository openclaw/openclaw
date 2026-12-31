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

const WORD_CHARACTER = /[\p{L}\p{N}\p{M}_]/u;

function isWordCodePoint(codePoint: number | undefined): boolean {
  return codePoint !== undefined && WORD_CHARACTER.test(String.fromCodePoint(codePoint));
}

function codePointBefore(text: string, index: number): number | undefined {
  const low = text.charCodeAt(index - 1);
  const high = text.charCodeAt(index - 2);
  return low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff
    ? text.codePointAt(index - 2)
    : text.codePointAt(index - 1);
}

type SplitWordBridge = { text: string; lineNo: number; before: number; after: number };

function bridgeAcrossCut(
  text: string,
  cut: number,
  from: number,
  size: number,
  maxChars: number,
  lineNo: number,
): SplitWordBridge | undefined {
  const lower = Math.max(from, cut - size);
  const to = Math.min(text.length, cut + size);
  let start = cut;
  for (let point = codePointBefore(text, start); start > lower && isWordCodePoint(point);) {
    start -= (point ?? 0) > 0xffff ? 2 : 1;
    point = codePointBefore(text, start);
  }
  let end = cut;
  for (let point = text.codePointAt(end); end < to && isWordCodePoint(point);) {
    end += (point ?? 0) > 0xffff ? 2 : 1;
    point = text.codePointAt(end);
  }
  if (start === cut || end === cut || start <= lower || end >= to || end - start > size) {
    return undefined;
  }
  const pad = Math.floor((size - (end - start)) / 2);
  let left = Math.max(from, start - pad);
  let right = Math.min(to, end + pad);
  const leftUnit = text.charCodeAt(left);
  if (leftUnit >= 0xdc00 && leftUnit <= 0xdfff) {
    left += 1;
  }
  const rightUnit = text.charCodeAt(right - 1);
  if (rightUnit >= 0xd800 && rightUnit <= 0xdbff) {
    right -= 1;
  }
  let bridge = text.slice(left, right);
  if (estimateStringChars(bridge) > maxChars) {
    bridge = text.slice(start, end);
  }
  return estimateStringChars(bridge) > maxChars
    ? undefined
    : { text: bridge, lineNo, before: cut - start, after: end - cut };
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
  let pendingBridge: SplitWordBridge | undefined;

  const emit = (text: string, startLine: number, endLine: number) => {
    onChunk({ startLine, endLine, text, hash: sha256Hex(text), embeddingInput: { text } });
  };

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
    emit(text, firstEntry.lineNo, lastEntry.lineNo);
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
    const bridge = pendingBridge;
    pendingBridge = undefined;
    let joined = true;
    if (currentChars + lineSize > maxChars && current.length > 0) {
      flush();
      carryOverlap(Math.min(overlapChars, Math.max(0, maxChars - lineSize)));
      const carried = current.at(-1);
      joined = carried?.lineNo === lineNo && carried.line.length >= (bridge?.before ?? 0);
    }
    if (bridge && !(joined && segment.length >= bridge.after)) {
      emit(bridge.text, bridge.lineNo, bridge.lineNo);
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
          if (!endOfLine && line.length - start <= maxChars + overlapChars) {
            pendingLine = line.slice(start);
            break;
          }
          const coarse = truncateUtf16Safe(line.slice(start), maxChars);
          const coarseChars = estimateStringChars(coarse);
          if (coarseChars > maxChars) {
            let partStart = 0;
            let partEnd = 0;
            let partChars = 0;
            for (const character of coarse) {
              const chars = estimateStringChars(character);
              if (partChars + chars > maxChars) {
                appendSegment(coarse.slice(partStart, partEnd), lineNo, partChars);
                pendingBridge = bridgeAcrossCut(
                  line,
                  start + partEnd,
                  start,
                  overlapChars,
                  maxChars,
                  lineNo,
                );
                partStart = partEnd;
                partChars = 0;
              }
              partEnd += character.length;
              partChars += chars;
            }
            appendSegment(coarse.slice(partStart), lineNo, partChars);
          } else {
            appendSegment(coarse, lineNo, coarseChars);
          }
          start += coarse.length;
          if (start < line.length) {
            pendingBridge = bridgeAcrossCut(
              line,
              start,
              start - coarse.length,
              overlapChars,
              maxChars,
              lineNo,
            );
          }
        }
      }
    },
    flush() {
      flush();
      current = [];
      currentChars = 0;
      pendingBridge = undefined;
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
