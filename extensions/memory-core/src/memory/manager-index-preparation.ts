import type { MemoryEmbeddingProvider } from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import {
  blankDreamingFencedRanges,
  chunkMarkdown,
  extractCuratedEntryRecallMetadata,
  enforceEmbeddingMaxInputTokens,
  hashText,
  remapChunkLines,
  stripMemoryAnnotationCarriers,
  type MemoryChunk,
  type MemoryEntryProvenance,
  type MemorySource,
} from "openclaw/plugin-sdk/memory-core-host-engine-indexing";
import type {
  SessionEntryStream,
  SessionEntrySummary,
} from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import { estimateStringChars } from "openclaw/plugin-sdk/text-utility-runtime";
import type { IndexedMemoryChunk } from "./manager-chunk-writer.js";
import { chunkSessionContentAtResetBoundary } from "./manager-reset-chunk-boundary.js";
import type { resolveMemoryPathClassification } from "./memory-path-provenance.js";

export type MemoryIndexEntry = {
  path: string;
  absPath: string;
  mtimeMs: number;
  size: number;
  hash: string;
  kind?: "markdown" | "multimodal";
  contentText?: string;
  sessionId?: string;
  streamSessionExport?: (stream: SessionEntryStream) => Promise<SessionEntrySummary | null>;
};

export type MemoryIndexPreparationInput = {
  entry: Pick<MemoryIndexEntry, "path" | "mtimeMs"> & {
    lineMap?: number[];
    lineProvenance?: MemoryEntryProvenance[];
  };
  source: MemorySource;
  content: string;
  pathClassification: Awaited<ReturnType<typeof resolveMemoryPathClassification>>;
  chunking: { tokens: number; overlap: number };
  cutoffLine?: number;
  provider?: Pick<MemoryEmbeddingProvider, "id" | "maxInputTokens">;
  hardMaxInputTokens: number;
};

function isHeadingOrBlank(line: string): boolean {
  return !line.trim() || /^ {0,3}#{1,6}(?:\s|$)/u.test(line);
}

export function prepareMemoryIndexChunks({
  entry,
  source,
  content,
  pathClassification,
  chunking,
  cutoffLine,
  provider,
  hardMaxInputTokens,
}: MemoryIndexPreparationInput): { contentHash: string | undefined; chunks: IndexedMemoryChunk[] } {
  const contentHash = source === "memory" ? hashText(content) : undefined;
  const normalizedEntryPath = entry.path.replaceAll("\\", "/");
  const perEntry =
    source === "memory" &&
    (normalizedEntryPath === "MEMORY.md" || normalizedEntryPath === "USER.md");
  // Managed dreaming ranges are scratchwork: blank them before chunking so
  // they never reach the index or earn recall signal. Blanking (not deleting)
  // keeps surviving lines at their original numbers for citations, and the
  // shared snapshot below means heading carry-over and recall metadata read
  // the same blanked lines, so fenced annotations cannot set a surviving
  // chunk's importance, triggers, or project scope.
  const visibleContent = source === "memory" ? blankDreamingFencedRanges(content) : content;
  const indexingContent =
    source === "memory" ? stripMemoryAnnotationCarriers(visibleContent) : content;
  // All chunks share one source snapshot; splitting per chunk makes indexing quadratic.
  const sourceLines = source === "memory" ? visibleContent.replace(/\r\n/gu, "\n").split("\n") : [];
  const chunkOptions = { ...chunking, perEntry };
  const maxMergedChunkEstimatedChars = Math.max(32, chunking.tokens * 4);
  const baseChunks: MemoryChunk[] = [];
  let pendingHeadings: MemoryChunk | undefined;
  for (const chunk of source === "sessions"
    ? chunkSessionContentAtResetBoundary({
        content: indexingContent,
        cutoffLine,
        lineMap: entry.lineMap,
        chunking: chunkOptions,
      })
    : chunkMarkdown(indexingContent, chunkOptions)) {
    if (!chunk.text.trim()) {
      continue;
    }
    if (source === "memory") {
      const previous =
        pendingHeadings && chunk.endLine > pendingHeadings.endLine ? pendingHeadings : undefined;
      const firstNewLine = Math.max(chunk.startLine, (previous?.endLine ?? 0) + 1);
      const following = chunk.text.split("\n").slice(firstNewLine - chunk.startLine);
      const headingsOnly = following.every(isHeadingOrBlank);
      if (previous) {
        const mergedText = [previous.text, ...following].join("\n");
        if (!headingsOnly || estimateStringChars(mergedText) <= maxMergedChunkEstimatedChars) {
          chunk.text = mergedText;
          chunk.startLine = previous.startLine;
          chunk.hash = hashText(chunk.text);
          baseChunks.pop();
        }
      }
      pendingHeadings =
        headingsOnly &&
        chunk.entryStartLine === undefined &&
        following.every(
          (line, index) =>
            !line.includes("<!--") &&
            line.trimEnd() === (sourceLines[firstNewLine + index - 1] ?? "").trimEnd(),
        )
          ? chunk
          : undefined;
    }
    chunk.provenance = resolveChunkProvenance(entry, source, chunk, pathClassification.originClass);
    baseChunks.push(chunk);
  }
  const recallMetadata = new Map<string, ReturnType<typeof extractCuratedEntryRecallMetadata>>();
  const chunks = (
    provider !== undefined
      ? enforceEmbeddingMaxInputTokens(provider, baseChunks, hardMaxInputTokens)
      : baseChunks
  ).map((chunk): IndexedMemoryChunk => {
    delete chunk.embeddingInput;
    const start = chunk.entryStartLine ?? chunk.startLine;
    const end = chunk.entryEndLine ?? chunk.endLine;
    const span = `${start}:${end}`;
    let metadata = recallMetadata.get(span);
    if (!metadata) {
      metadata = extractCuratedEntryRecallMetadata({
        curatedRoot: pathClassification.curatedRoot,
        projectScopeEligible:
          source === "memory" && normalizedEntryPath.toUpperCase() !== "USER.MD",
        sourceLines: sourceLines.slice(start - 1, end),
      });
      recallMetadata.set(span, metadata);
    }
    return Object.assign(chunk, metadata);
  });
  if (source === "sessions" && "lineMap" in entry) {
    remapChunkLines(chunks, entry.lineMap);
  }
  return { contentHash, chunks };
}

export function resolveChunkProvenance(
  entry: Pick<MemoryIndexEntry, "mtimeMs"> & { lineProvenance?: readonly MemoryEntryProvenance[] },
  source: MemorySource,
  chunk: MemoryChunk,
  pathOriginClass: MemoryEntryProvenance["originClass"],
): MemoryEntryProvenance {
  const lineProvenance = entry.lineProvenance?.slice(chunk.startLine - 1, chunk.endLine) ?? [];
  if (source === "sessions" && lineProvenance.length > 0) {
    const originPriority = ["owner", "agent", "system", "untrusted"] as const;
    const originClass = originPriority.findLast((origin) =>
      lineProvenance.some((item) => item.originClass === origin),
    );
    const sessionKinds = new Set(lineProvenance.map((item) => item.sessionKind));
    const supersedesKeys = new Set(
      lineProvenance.flatMap((item) => (item.supersedesKey ? [item.supersedesKey] : [])),
    );
    return {
      originClass: originClass ?? "untrusted",
      sessionKind:
        sessionKinds.size === 1 ? (lineProvenance[0]?.sessionKind ?? "unknown") : "unknown",
      observedAt: Math.max(...lineProvenance.map((item) => item.observedAt)),
      ...(supersedesKeys.size === 1 ? { supersedesKey: [...supersedesKeys][0] } : {}),
    };
  }

  return {
    originClass: pathOriginClass,
    sessionKind: "unknown",
    observedAt: Math.max(0, Math.floor(entry.mtimeMs)),
  };
}
