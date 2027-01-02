import { hashText, type MemorySource } from "openclaw/plugin-sdk/memory-core-host-engine-indexing";
import type { IndexedMemoryChunk } from "./manager-chunk-writer.js";

export function memoryChunkRowId(
  source: MemorySource,
  pathname: string,
  chunk: Pick<IndexedMemoryChunk, "startLine" | "endLine" | "hash">,
  model: string,
): string {
  return hashText(
    `${source}:${pathname}:${chunk.startLine}:${chunk.endLine}:${chunk.hash}:${model}`,
  );
}
