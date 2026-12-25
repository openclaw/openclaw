import { opendir } from "node:fs/promises";
import path from "node:path";
import { IDLE_GC_MS } from "../agents/worktrees/retention.js";
import { LOOSE_EXEC_OUTPUT, OUTPUT_FOLDER } from "../shared/saved-output-expiry.js";
import { hasErrnoCode } from "./errno.js";
import type { SavedOutputOperation, SavedOutputResult } from "./saved-output-files.js";
import { SCRATCH_INSPECT_BATCH_SIZE } from "./scratch-cleanup-tree.js";
import {
  DELETE_BATCH_DELAY_MS,
  recordScratchError,
  type ScratchCleanupResult,
  scratchCleanupPool,
} from "./scratch-cleanup.js";

async function* listNames(
  root: string,
  directory: string,
  pattern: RegExp,
  pause: (milliseconds: number) => Promise<void>,
) {
  let names: string[] = [];
  let visited = 0;
  try {
    for await (const { name } of await opendir(path.join(root, directory))) {
      if (pattern.test(name)) {
        names.push(path.join(directory, name));
      }
      if (++visited % SCRATCH_INSPECT_BATCH_SIZE === 0) {
        yield names;
        names = [];
        await pause(0);
      }
    }
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
  }
  if (names.length > 0) {
    yield names;
  }
}

export async function cleanSavedOutput(params: {
  root: string;
  directory: string;
  now: number;
  listRunning: () => string[];
  readChatActivity: (since: number) => Promise<ReadonlyMap<string, number>>;
  assertCurrent: () => void;
  pause: (milliseconds: number) => Promise<void>;
  signal?: AbortSignal;
  result: ScratchCleanupResult;
}): Promise<void> {
  const { root, directory, now, result, signal } = params;
  const cutoff = now - IDLE_GC_MS;
  const run = async (operation: SavedOutputOperation): Promise<SavedOutputResult> => {
    params.assertCurrent();
    const names =
      operation.operation === "refresh" ? [...operation.active.keys()] : operation.names;
    const inputBytes = names.reduce((total, name) => total + name.length, 0);
    const reply = await scratchCleanupPool().run(
      { type: "saved-output", root, directory, ...operation },
      { signal, inputBytes },
    );
    if (reply.type !== "saved-output") {
      throw new Error(reply.type === "failed" ? reply.message : "Invalid saved output receipt");
    }
    result.entriesRemoved += reply.entriesRemoved;
    result.filesRemoved += reply.filesRemoved;
    result.bytesRemoved += reply.bytesRemoved;
    for (const error of reply.errors) {
      recordScratchError(result, error);
    }
    if (operation.operation === "refresh" && reply.errors.length > 0) {
      throw new Error("Saved output in use could not be protected; its cleanup was skipped");
    }
    params.assertCurrent();
    return reply;
  };
  const expire = async (names: string[]) => {
    for (let next = 0; next < names.length;) {
      const reply = await run({ operation: "expire", names: names.slice(next), cutoff });
      next += reply.processed;
      result.scanned += reply.processed;
      if (reply.filesRemoved + reply.entriesRemoved > 0) {
        await params.pause(DELETE_BATCH_DELAY_MS);
      }
    }
  };
  const active = new Map(params.listRunning().map((name) => [name, now]));
  await run({ operation: "refresh", active });
  for await (const names of listNames(root, "", LOOSE_EXEC_OUTPUT, params.pause)) {
    await expire(names);
  }
  let chatsRefreshed = false;
  for await (const names of listNames(root, directory, OUTPUT_FOLDER, params.pause)) {
    if (!chatsRefreshed) {
      await run({ operation: "refresh", active: await params.readChatActivity(cutoff) });
      chatsRefreshed = true;
    }
    await expire(names);
  }
}
