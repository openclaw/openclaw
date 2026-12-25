import type { MemorySource } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import type { IndexedMemoryChunk } from "./manager-chunk-writer.js";
import type { MemoryIndexDatabase } from "./manager-database-context.js";
import type { SessionIndexCheckpoint } from "./manager-session-checkpoint.js";
import { memoryChunkRowId } from "./manager-source-index-kernel.js";
import type { MemoryIndexWorkItem, MemorySyncProviderGeneration } from "./manager-sync-base.js";

export type PreparedMemoryIndexEntry = {
  entry: MemoryIndexWorkItem["entry"];
  source: MemorySource;
  chunks: IndexedMemoryChunk[];
  retained?: IndexedMemoryChunk[];
  removedIds?: string[];
  structuredInputBytes?: number;
  checkpoint?: SessionIndexCheckpoint;
};

export async function retainIndexedSessionChunks(
  prepared: PreparedMemoryIndexEntry,
  database: MemoryIndexDatabase,
  generation: MemorySyncProviderGeneration | null,
  assertCurrent: () => void,
): Promise<PreparedMemoryIndexEntry> {
  const { entry, source, chunks } = prepared;
  if (
    entry.kind === "multimodal" ||
    chunks.length === 0 ||
    database.isShadow ||
    prepared.removedIds
  ) {
    return prepared;
  }
  const indexed = await database.read(
    { type: "source.chunks", input: { source, path: entry.path } },
    assertCurrent,
  );
  const semantic = generation?.kind === "semantic";
  const keep = new Map(
    indexed.filter((row) => row.embedded || !semantic).map((row) => [row.id, row]),
  );
  if (keep.size === 0) {
    return prepared;
  }
  const model = generation?.provider?.model ?? "fts-only";
  const written: IndexedMemoryChunk[] = [];
  const retained: IndexedMemoryChunk[] = [];
  const planned = new Set<string>();
  for (const chunk of chunks) {
    const id = memoryChunkRowId(source, entry.path, chunk, model);
    if (!planned.has(id)) {
      planned.add(id);
      const current = keep.get(id);
      if (!current) {
        written.push(chunk);
      } else if (
        current.importance !== chunk.importance ||
        current.triggers !== chunk.triggers ||
        current.projectKey !== chunk.projectKey ||
        current.originClass !== (chunk.provenance?.originClass ?? "untrusted") ||
        current.sessionKind !== (chunk.provenance?.sessionKind ?? "unknown") ||
        (chunk.provenance && current.observedAt !== chunk.provenance.observedAt) ||
        current.supersedesKey !== (chunk.provenance?.supersedesKey ?? null)
      ) {
        retained.push(chunk);
      }
    }
  }
  if (source === "memory" && written.length === planned.size) {
    return prepared;
  }
  return {
    ...prepared,
    chunks: written,
    retained,
    removedIds: indexed.filter((row) => !planned.has(row.id)).map((row) => row.id),
  };
}
