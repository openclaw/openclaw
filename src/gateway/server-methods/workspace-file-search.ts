import type {
  SessionFileBrowserEntry,
  SessionFileRelevance,
} from "../../../packages/gateway-protocol/src/index.js";
import { foldSearchCase } from "../../shared/search-case.js";
import {
  listWorkspacePath,
  sortDirents,
  toWorkspaceBrowserEntry,
  type WorkspaceRoot,
} from "./workspace-fs.js";

export const MAX_SEARCH_ENTRIES = 500;
const MAX_SEARCH_VISITED_ENTRIES = 5_000;
const REMOTE_LIST_CONCURRENCY = 8;
export const SEARCH_IGNORED_DIRS = new Set([".git", ".hg"]);
export const SEARCH_INCOMPLETE_DIRS = new Set([
  ".next",
  ".turbo",
  ".yarn",
  "coverage",
  "dist",
  "node_modules",
]);

export async function searchWorkspaceEntries(
  readRoot: string | WorkspaceRoot,
  searches: readonly string[],
  relevance?: ReadonlyMap<string, SessionFileRelevance>,
  assertCurrent?: () => void,
) {
  const results = searches.map((search) => ({
    query: foldSearchCase(search).normalize("NFC"),
    // SAFETY: each search starts with an empty list populated only with browser entries.
    entries: [] as SessionFileBrowserEntry[],
    truncated: false,
    open: true,
  }));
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
  const concurrency =
    typeof readRoot !== "string" && "access" in readRoot ? REMOTE_LIST_CONCURRENCY : 1;
  const search = new AbortController();
  const list = (dir: string) => {
    const listing = listWorkspacePath(
      readRoot,
      dir,
      () => {
        search.signal.throwIfAborted();
        assertCurrent?.();
      },
      search.signal,
    );
    void listing.catch(() => {});
    return listing;
  };
  const directories = [""];
  const listings: ReturnType<typeof list>[] = [];
  try {
    for (const [index, dir] of directories.entries()) {
      if (shouldStop()) {
        break;
      }
      assertCurrent?.();
      for (const next of directories.slice(listings.length, index + concurrency)) {
        listings.push(list(next));
      }
      const dirents = await listings[index];
      if (!dirents) {
        continue;
      }
      for (const dirent of sortDirents(dirents)) {
        if (shouldStop()) {
          break;
        }
        visited += 1;
        const browserPath = dir ? `${dir}/${dirent.name}` : dirent.name;
        const folded = foldSearchCase(browserPath).normalize("NFC");
        for (const result of results) {
          if (result.open && folded.includes(result.query)) {
            const entry = toWorkspaceBrowserEntry(browserPath, dirent, relevance);
            if (entry) {
              result.entries.push(entry);
            }
          }
        }
        if (dirent.isDirectory) {
          if (SEARCH_INCOMPLETE_DIRS.has(dirent.name)) {
            for (const result of results) {
              result.truncated ||= result.open;
            }
          } else if (!SEARCH_IGNORED_DIRS.has(dirent.name)) {
            directories.push(browserPath);
          }
        }
      }
    }
  } finally {
    search.abort();
  }
  return results.map(({ entries, truncated }) => ({ entries, truncated }));
}
