import { IDLE_GC_MS } from "../agents/worktrees/retention.js";
import type { SavedOutputRequest, SavedOutputResult } from "./saved-output-files.js";
import { SCRATCH_INSPECT_BATCH_SIZE } from "./scratch-cleanup-tree.js";
import {
  DELETE_BATCH_DELAY_MS,
  recordScratchError,
  type ScratchCleanupResult,
  scratchCleanupPool,
} from "./scratch-cleanup.js";

export async function cleanSavedOutput(params: {
  root: string;
  directory: string;
  now: number;
  listRunning: () => ReadonlySet<string>;
  assertCurrent: () => void;
  pause: (milliseconds: number) => Promise<void>;
  signal?: AbortSignal;
  result: ScratchCleanupResult;
}): Promise<void> {
  const { root, result, signal } = params;
  const cutoff = params.now - IDLE_GC_MS;
  const run = async (request: SavedOutputRequest): Promise<SavedOutputResult> => {
    params.assertCurrent();
    const inputBytes =
      "names" in request ? request.names.reduce((total, name) => total + name.length, 0) : 0;
    const reply = await scratchCleanupPool().run(request, { signal, inputBytes });
    if (reply.type !== "saved-output") {
      throw new Error(reply.type === "failed" ? reply.message : "Invalid saved output receipt");
    }
    result.entriesRemoved += reply.entriesRemoved;
    result.filesRemoved += reply.filesRemoved;
    result.bytesRemoved += reply.bytesRemoved;
    for (const error of reply.errors) {
      recordScratchError(result, error);
    }
    params.assertCurrent();
    return reply;
  };
  const { names } = await run({
    type: "saved-output",
    operation: "list",
    root,
    directory: params.directory,
  });
  for (let next = 0; next < names.length;) {
    const { processed, filesRemoved, entriesRemoved, skippedLive } = await run({
      type: "saved-output",
      operation: "expire",
      root,
      names: names.slice(next, next + SCRATCH_INSPECT_BATCH_SIZE),
      running: params.listRunning(),
      cutoff,
    });
    next += processed;
    result.scanned += processed;
    result.skippedLive += skippedLive;
    await params.pause(filesRemoved + entriesRemoved > 0 ? DELETE_BATCH_DELAY_MS : 0);
  }
}
