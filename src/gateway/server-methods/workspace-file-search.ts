import type {
  SessionFileBrowserEntry,
  SessionFileRelevance,
} from "../../../packages/gateway-protocol/src/index.js";
import { foldSearchCase } from "../../shared/search-case.js";
import {
  buildWorkspaceDirectoryRelevance,
  hydrateWorkspaceSearchEntry,
  listWorkspaceSearchEntries,
  mapWithConcurrency,
  openWorkspaceRoot,
  sortDirents,
  toWorkspaceBrowserEntry,
  type WorkspaceRoot,
  type WorkspaceSearchDirEntry,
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

type PendingSearchMatch = {
  browserPath: string;
  dirent: WorkspaceSearchDirEntry;
};

export async function searchWorkspaceEntries(
  readRoot: string | WorkspaceRoot,
  searches: readonly string[],
  relevance?: ReadonlyMap<string, SessionFileRelevance>,
  assertCurrent?: () => void,
) {
  const results = searches.map((search) => ({
    query: foldSearchCase(search).normalize("NFC"),
    matchedPaths: [] as string[],
    truncated: false,
    open: true,
  }));
  const workspaceRoot = typeof readRoot === "string" ? await openWorkspaceRoot(readRoot) : readRoot;
  if (!workspaceRoot) {
    return results.map(({ truncated }) => ({
      entries: [] as SessionFileBrowserEntry[],
      truncated,
    }));
  }

  let visited = 0;
  const shouldStop = () => {
    let open = false;
    for (const result of results) {
      if (
        result.open &&
        (result.matchedPaths.length >= MAX_SEARCH_ENTRIES || visited >= MAX_SEARCH_VISITED_ENTRIES)
      ) {
        result.open = false;
        result.truncated = true;
      }
      open ||= result.open;
    }
    return !open;
  };

  const pendingMatches = new Map<string, PendingSearchMatch>();
  const pending: string[] = [""];
  let pendingHead = 0;

  while (pendingHead < pending.length) {
    if (shouldStop()) {
      break;
    }
    const batchEnd = Math.min(pending.length, pendingHead + SEARCH_BFS_CONCURRENCY);
    const batchDirs = pending.slice(pendingHead, batchEnd);
    pendingHead = batchEnd;

    const batchListings = await Promise.all(
      batchDirs.map((dir) => listWorkspaceSearchEntries(workspaceRoot, dir, assertCurrent)),
    );

    let stopped = false;
    for (let i = 0; i < batchDirs.length; i += 1) {
      if (shouldStop()) {
        break;
      }
      const dir = batchDirs[i];
      const dirents = batchListings[i];
      if (!dirents) {
        continue;
      }
      const dirPrefix = dir ? `${dir}/` : "";
      for (const dirent of sortDirents(dirents)) {
        if (shouldStop()) {
          stopped = true;
          break;
        }
        visited += 1;
        const browserPath = dirPrefix ? `${dirPrefix}${dirent.name}` : dirent.name;
        const folded = foldSearchCase(browserPath).normalize("NFC");
        const isEligibleKind = dirent.isDirectory || dirent.isFile !== false;
        for (const result of results) {
          if (result.open && isEligibleKind && folded.includes(result.query)) {
            result.matchedPaths.push(browserPath);
            if (!pendingMatches.has(browserPath)) {
              pendingMatches.set(browserPath, { browserPath, dirent });
            }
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
      if (stopped) {
        break;
      }
    }
  }

  const directoryRelevance = buildWorkspaceDirectoryRelevance(relevance);
  const uniqueMatches = [...pendingMatches.values()];
  const hydrated = await mapWithConcurrency(
    uniqueMatches,
    SEARCH_HYDRATE_CONCURRENCY,
    async ({ browserPath, dirent }) => {
      const fullDirent = await hydrateWorkspaceSearchEntry(
        workspaceRoot,
        browserPath,
        dirent,
        assertCurrent,
      );
      return fullDirent
        ? toWorkspaceBrowserEntry(browserPath, fullDirent, relevance, directoryRelevance)
        : undefined;
    },
  );
  const entriesByPath = new Map<string, SessionFileBrowserEntry>();
  for (let i = 0; i < uniqueMatches.length; i += 1) {
    const entry = hydrated[i];
    const match = uniqueMatches[i];
    if (entry && match) {
      entriesByPath.set(match.browserPath, entry);
    }
  }

  return results.map(({ matchedPaths, truncated }) => {
    const entries: SessionFileBrowserEntry[] = [];
    for (const browserPath of matchedPaths) {
      const entry = entriesByPath.get(browserPath);
      if (entry) {
        entries.push(entry);
      }
    }
    return { entries, truncated };
  });
}
