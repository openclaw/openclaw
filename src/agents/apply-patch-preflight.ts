import { createAbortError } from "../infra/abort-signal.js";
import { lstatIfExists } from "../infra/path-existence.js";
import {
  type ApplyPatchFileOptions,
  patchTargetExistsError,
  type PatchFileOps,
} from "./apply-patch-file-ops.js";
import type { Hunk } from "./apply-patch-parse.js";
import { applyUpdateHunk } from "./apply-patch-update.js";

export type PatchTarget = { resolved: string; queueKey: string; display: string };
export type ResolvedHunk = {
  hunk: Hunk;
  target: PatchTarget;
  moveTarget?: PatchTarget;
  /** Preflight state keys; see `preflightPatchHunks`. Commit compares them to detect moves. */
  stage: string;
  moveStage?: string;
  /** Queue identities held for the run, including a path's identity once a link on it is gone. */
  keys: string[];
  /** Moving the source removes its contents, not only a final link to them. */
  removesContents: boolean;
  /** Snapshot admission refused a path an earlier removal frees; admission repeats in commit order. */
  readmit?: true;
  /** The preflight cannot read the source before the commit pass admits it. */
  unread?: true;
  /** Shared stage of an unrestricted host hardlink, whose names have separate queue keys. */
  contentStage?: string;
};

export const PATH_STAGE = "\0path\0";
const REMOVED = Symbol("removed");

/**
 * Reject predictable patch failures (missing file, context mismatch, invalid
 * UTF-8) before any hunk mutates the workspace. Staged contents follow earlier
 * adds, updates, deletes, and moves by physical identity. A path at a removed
 * link, or under a removed path, stages by spelling and starts out removed.
 */
export async function preflightPatchHunks(
  hunks: ResolvedHunk[],
  fileOps: PatchFileOps,
  options: ApplyPatchFileOptions,
): Promise<void> {
  // Absent: read the file; null: the commit pass admits and reads it first.
  const staged = new Map<string, string | null | typeof REMOVED>();
  async function checkEntry(
    target: PatchTarget,
    stage: string,
    operation: "add" | "move" | "delete",
    readmit?: boolean,
  ) {
    if (options.sandbox || staged.size === 0) {
      return;
    }
    const planned = staged.get(stage);
    if (planned === null || (planned === undefined && (readmit || stage.startsWith(PATH_STAGE)))) {
      return;
    }
    const exists =
      planned === undefined
        ? (await lstatIfExists(target.resolved)) !== undefined
        : planned !== REMOVED;
    if (exists === (operation === "delete") || hasCaseVariant(staged, stage)) {
      return;
    }
    if (operation === "delete") {
      throw new Error(`Cannot delete ${target.display}: file not found.`);
    }
    throw patchTargetExistsError(target.display, operation);
  }
  for (const entry of hunks) {
    throwIfPatchAborted(options.signal);
    const { hunk, target, moveStage, removesContents, unread } = entry;
    if (hunk.kind !== "update") {
      await checkEntry(target, entry.stage, hunk.kind, entry.readmit);
      staged.set(entry.stage, hunk.kind === "add" ? hunk.contents : REMOVED);
      continue;
    }
    // A hardlink name shares its file's contents until this patch removes that name.
    const stage =
      entry.contentStage && !staged.has(entry.stage) && !entry.stage.startsWith(PATH_STAGE)
        ? entry.contentStage
        : entry.stage;
    const current = staged.has(stage)
      ? staged.get(stage)
      : stage.startsWith(PATH_STAGE)
        ? REMOVED
        : unread
          ? null
          : undefined;
    let unreadable = false;
    const applied =
      current === null
        ? null
        : await applyUpdateHunk(target.resolved, hunk.chunks, {
            readFile:
              current === undefined
                ? (filePath) =>
                    fileOps.readFile(filePath).catch((error: unknown) => {
                      unreadable = true;
                      throw error;
                    })
                : async () => readStaged(current),
          }).catch((error: unknown) => {
            if (unreadable && hasCaseVariant(staged, stage)) {
              return null;
            }
            throw error;
          });
    if (moveStage !== undefined && moveStage !== entry.stage) {
      if (entry.moveTarget) {
        await checkEntry(entry.moveTarget, moveStage, "move", entry.readmit);
      }
      if (removesContents) {
        // Moving one name away leaves the other names of a hardlink in place.
        staged.set(entry.stage, REMOVED);
      }
      staged.set(moveStage, applied);
    } else {
      staged.set(stage, applied);
    }
  }
}

/**
 * A missing path keeps its spelling in its identity, so on a case-insensitive
 * filesystem a file an earlier hunk creates can stage under another spelling.
 * Leave such an unreadable path to the commit pass.
 */
function hasCaseVariant(staged: ReadonlyMap<string, unknown>, stage: string): boolean {
  const folded = stage.toLowerCase();
  for (const key of staged.keys()) {
    if (key !== stage && key.toLowerCase() === folded) {
      return true;
    }
  }
  return false;
}

function readStaged(current: string | typeof REMOVED): string {
  if (current === REMOVED) {
    throw new Error("an earlier hunk in this patch removes it");
  }
  return current;
}

export function throwIfPatchAborted(signal: AbortSignal | undefined) {
  if (signal?.aborted) {
    throw createAbortError("Aborted", { cause: signal.reason });
  }
}
