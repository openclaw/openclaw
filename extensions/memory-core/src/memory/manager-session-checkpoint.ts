import type {
  MarkdownChunkerWindow,
  MemoryEntryProvenance,
} from "openclaw/plugin-sdk/memory-core-host-engine-indexing";
import type { SessionEntryResume } from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import type { IndexedMemoryChunk } from "./manager-chunk-writer.js";
import { memoryChunkRowId } from "./manager-source-index-kernel.js";

export type SessionIndexLine = {
  text: string;
  lineNo: number;
  endOfLine: boolean;
  sourceLine: number;
  provenance?: MemoryEntryProvenance;
};

export type SessionChunkResume = {
  lineCount: number;
  window: MarkdownChunkerWindow;
  facts: SessionIndexLine[];
  crossedReset: boolean;
};

export type SessionIndexCheckpoint = {
  settings: string;
  exported: SessionEntryResume;
  chunking: SessionChunkResume;
  tailIds: string[];
};

export type PreparedSessionIndex = {
  chunks: IndexedMemoryChunk[];
  tail: IndexedMemoryChunk[];
  resumed: boolean;
  next?: SessionChunkResume;
  exported?: SessionEntryResume;
};

const MAX_CHECKPOINTS = 256;

export class SessionCheckpoints extends Map<string, SessionIndexCheckpoint> {
  override set(path: string, checkpoint: SessionIndexCheckpoint): this {
    this.delete(path);
    super.set(path, checkpoint);
    if (this.size > MAX_CHECKPOINTS) {
      this.delete(this.keys().next().value!);
    }
    return this;
  }

  replaceWith(rebuilt: SessionCheckpoints): void {
    this.clear();
    for (const [path, checkpoint] of rebuilt) {
      this.set(path, checkpoint);
    }
  }
}

export function sessionContentHash(sourceHash: string): string {
  return sourceHash.startsWith("sqlite:")
    ? sourceHash.slice(sourceHash.lastIndexOf(":") + 1)
    : sourceHash;
}

export function planSessionChunks(
  prepared: PreparedSessionIndex,
  source: { path: string; hash: string; settings?: string; previous?: SessionIndexCheckpoint },
  model: string,
) {
  const { chunks, tail, next, exported } = prepared;
  const idOf = (chunk: IndexedMemoryChunk) =>
    memoryChunkRowId("sessions", source.path, chunk, model);
  const ids = chunks.map(idOf);
  const tailIds = tail.map(idOf);
  const settled = new Set(ids.slice(0, ids.length - tail.length));
  const checkpoint =
    source.settings !== undefined &&
    next &&
    exported?.hash === sessionContentHash(source.hash) &&
    tailIds.length > 0 &&
    !tailIds.some((id) => settled.has(id))
      ? { settings: source.settings, exported, chunking: next, tailIds }
      : undefined;
  if (!prepared.resumed || !source.previous) {
    return { chunks, checkpoint };
  }
  const planned = new Set(ids);
  const present = new Set(source.previous.tailIds);
  return {
    chunks: chunks.filter((_, index) => {
      const id = ids[index]!;
      return !present.has(id) && present.add(id);
    }),
    retained: [],
    removedIds: source.previous.tailIds.filter((id) => !planned.has(id)),
    checkpoint,
  };
}
