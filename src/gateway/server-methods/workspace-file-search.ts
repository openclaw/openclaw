import type {
  SessionFileBrowserEntry,
  SessionFileRelevance,
} from "../../../packages/gateway-protocol/src/index.js";
import type { DirectoryEntry } from "../../infra/directory-entries.js";
import { foldSearchCase } from "../../shared/search-case.js";
import { runTasksWithConcurrency } from "../../utils/run-with-concurrency.js";
import {
  buildWorkspaceDirectoryRelevance,
  hasCompleteWorkspaceDirEntry,
  listWorkspaceSearchEntries,
  openWorkspaceRoot,
  resolveWorkspaceDirEntry,
  sortDirents,
  toWorkspaceBrowserEntry,
  type WorkspaceRoot,
} from "./workspace-fs.js";

export const MAX_SEARCH_ENTRIES = 500;
const MAX_SEARCH_VISITED_ENTRIES = 5_000;
const SEARCH_BFS_CONCURRENCY = 16;
const SEARCH_HYDRATE_CONCURRENCY = 16;
export const SEARCH_IGNORED_DIRS = new Set([".git", ".hg"]);
export const SEARCH_INCOMPLETE_DIRS = new Set([
  ".next",
  ".turbo",
  ".yarn",
  "coverage",
  "dist",
  "node_modules",
]);

type DirectoryListingOutcome =
  | { ok: true; dirents: DirectoryEntry[] | undefined }
  | { ok: false; error: unknown };

type PendingHydration = {
  browserPath: string;
  dirent: DirectoryEntry;
  resultIndices: number[];
};

export async function searchWorkspaceEntries(
  readRoot: string | WorkspaceRoot,
  searches: readonly string[],
  relevance?: ReadonlyMap<string, SessionFileRelevance>,
  assertCurrent?: () => void,
) {
  const results = searches.map((search) => ({
    query: foldSearchCase(search).normalize("NFC"),
    entries: [] as SessionFileBrowserEntry[],
    truncated: false,
    open: true,
  }));
  const workspaceRoot = typeof readRoot === "string" ? await openWorkspaceRoot(readRoot) : readRoot;
  if (!workspaceRoot) {
    return results.map(({ entries, truncated }) => ({ entries, truncated }));
  }

  const directoryRelevance = buildWorkspaceDirectoryRelevance(relevance);
  let visited = 0;
  const shouldStop = () => {
    let open = false;
    for (const result of results) {
      if (
        result.open &&
        (result.entries.length >= MAX_SEARCH_ENTRIES || visited >= MAX_SEARCH_VISITED_ENTRIES)
      ) {
        result.open = false;
        result.truncated = true;
      }
      open ||= result.open;
    }
    return !open;
  };

  const pendingHydrations: PendingHydration[] = [];
  const flushHydrations = async () => {
    if (pendingHydrations.length === 0) {
      return;
    }
    const batch = pendingHydrations.splice(0);
    const { results: resolved } = await runTasksWithConcurrency({
      tasks: batch.map(({ browserPath, dirent }) => async () => {
        const fullDirent = await resolveWorkspaceDirEntry(
          workspaceRoot,
          browserPath,
          dirent,
          assertCurrent,
        );
        return fullDirent
          ? toWorkspaceBrowserEntry(browserPath, fullDirent, relevance, directoryRelevance)
          : undefined;
      }),
      limit: SEARCH_HYDRATE_CONCURRENCY,
      errorMode: "stop",
      throwOnError: true,
    });
    for (let i = 0; i < batch.length; i += 1) {
      const entry = resolved[i];
      const item = batch[i];
      if (!entry || !item) {
        continue;
      }
      for (const resultIndex of item.resultIndices) {
        const result = results[resultIndex];
        if (result?.open) {
          result.entries.push(entry);
          if (result.entries.length >= MAX_SEARCH_ENTRIES) {
            result.open = false;
            result.truncated = true;
          }
        }
      }
    }
  };

  const hydrationFlushThreshold = (): number => {
    let minRemaining = SEARCH_HYDRATE_CONCURRENCY;
    for (const result of results) {
      if (result.open) {
        const remaining = MAX_SEARCH_ENTRIES - result.entries.length;
        if (remaining < minRemaining) {
          minRemaining = remaining;
        }
      }
    }
    return Math.max(1, minRemaining);
  };

  const pending: string[] = [""];
  let pendingHead = 0;

  while (pendingHead < pending.length) {
    if (shouldStop()) {
      break;
    }
    assertCurrent?.();
    const batchEnd = Math.min(pending.length, pendingHead + SEARCH_BFS_CONCURRENCY);
    const batchDirs = pending.slice(pendingHead, batchEnd);
    pendingHead = batchEnd;

    const { results: batchOutcomes } = await runTasksWithConcurrency({
      tasks: batchDirs.map((dir) => async (): Promise<DirectoryListingOutcome> => {
        try {
          return {
            ok: true,
            dirents: await listWorkspaceSearchEntries(workspaceRoot, dir, assertCurrent),
          };
        } catch (error) {
          return { ok: false, error };
        }
      }),
      limit: SEARCH_BFS_CONCURRENCY,
      errorMode: "continue",
    });

    for (let i = 0; i < batchDirs.length; i += 1) {
      await flushHydrations();
      if (shouldStop()) {
        break;
      }
      assertCurrent?.();
      const outcome = batchOutcomes[i];
      if (!outcome) {
        continue;
      }
      if (!outcome.ok) {
        throw outcome.error;
      }
      const dirents = outcome.dirents;
      if (!dirents) {
        continue;
      }
      const dir = batchDirs[i] ?? "";
      const dirPrefix = dir ? `${dir}/` : "";
      for (const dirent of sortDirents(dirents)) {
        if (pendingHydrations.length >= hydrationFlushThreshold()) {
          await flushHydrations();
        }
        if (shouldStop()) {
          break;
        }
        visited += 1;
        const browserPath = dirPrefix ? `${dirPrefix}${dirent.name}` : dirent.name;
        const folded = foldSearchCase(browserPath).normalize("NFC");
        const matchedIndices: number[] = [];
        for (let r = 0; r < results.length; r += 1) {
          const result = results[r];
          if (result?.open && folded.includes(result.query)) {
            matchedIndices.push(r);
          }
        }
        if (matchedIndices.length > 0) {
          if (hasCompleteWorkspaceDirEntry(dirent)) {
            const entry = toWorkspaceBrowserEntry(
              browserPath,
              dirent,
              relevance,
              directoryRelevance,
            );
            if (entry) {
              for (const resultIndex of matchedIndices) {
                const result = results[resultIndex];
                if (result?.open) {
                  result.entries.push(entry);
                }
              }
            }
          } else {
            pendingHydrations.push({ browserPath, dirent, resultIndices: matchedIndices });
          }
        }
        if (dirent.isDirectory) {
          if (SEARCH_INCOMPLETE_DIRS.has(dirent.name)) {
            for (const result of results) {
              result.truncated ||= result.open;
            }
          } else if (!SEARCH_IGNORED_DIRS.has(dirent.name)) {
            pending.push(browserPath);
          }
        }
      }
    }
    await flushHydrations();
  }

  return results.map(({ entries, truncated }) => ({ entries, truncated }));
}
