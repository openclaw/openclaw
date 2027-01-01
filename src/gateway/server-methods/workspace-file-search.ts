import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "../../../packages/gateway-client/src/timeouts.js";
import type {
  SessionFileBrowserEntry,
  SessionFileRelevance,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  assertFsSafeFilesystemSuccess,
  runFsSafeFilesystemTask,
} from "../../infra/fs-safe-filesystem-worker.js";
import { withTimeout } from "../../infra/fs-safe.js";
import { foldSearchCase } from "../../shared/search-case.js";
import { WORKSPACE_PREVIEW_MAX_BYTES } from "../workspace-file-limits.js";
import {
  listWorkspacePath,
  literalHomeRelativePath,
  sortDirents,
  toWorkspaceBrowserEntry,
  type WorkspaceDirEntry,
  type WorkspaceRoot,
} from "./workspace-fs.js";

const TEXT_SEARCH_BATCH_SIZE = 16;
const DEFAULT_SEARCH_BUDGET_MS = (DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS * 2) / 3;
export const MAX_SEARCH_ENTRIES = 500;
const MAX_SEARCH_VISITED_ENTRIES = 5_000;
export const SEARCH_IGNORED_DIRS = new Set([".git", ".hg"]);
export const SEARCH_INCOMPLETE_DIRS = new Set([
  ".next",
  ".turbo",
  ".yarn",
  "coverage",
  "dist",
  "node_modules",
]);

export type WorkspaceTextSearchBudget = { startedAt: number; folderBudgetMs: number };

type SearchResult = {
  query: string;
  entries: SessionFileBrowserEntry[];
  candidates: { browserPath: string; dirent: WorkspaceDirEntry }[];
  truncated: boolean;
  open: boolean;
};

export async function searchWorkspaceEntries(
  readRoot: string | WorkspaceRoot,
  searches: readonly string[],
  relevance?: ReadonlyMap<string, SessionFileRelevance>,
  assertCurrent?: () => void,
  contents?: WorkspaceTextSearchBudget,
) {
  const results = searches.map<SearchResult>((search) => ({
    query: foldSearchCase(search).normalize("NFC"),
    entries: [],
    candidates: [],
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
  const contentRoot =
    typeof readRoot === "string" ? readRoot : "access" in readRoot ? undefined : readRoot.rootReal;
  const searchDeadline = contents
    ? contents.startedAt + Math.max(contents.folderBudgetMs, DEFAULT_SEARCH_BUDGET_MS)
    : 0;
  const pending: string[] = [""];
  while (pending.length > 0) {
    if (shouldStop()) {
      break;
    }
    const now = contents ? performance.now() : 0;
    const budget = contents ? Math.min(contents.folderBudgetMs, searchDeadline - now) : 0;
    if (contents && budget <= 0) {
      for (const result of results) {
        result.truncated = true;
      }
      break;
    }
    const dir = pending.shift()!;
    const listing = listWorkspacePath(readRoot, dir, assertCurrent);
    const dirents = contents
      ? await withTimeout(listing, budget).catch(() => undefined)
      : await listing;
    if (contents) {
      assertCurrent?.();
    }
    if (!dirents) {
      if (contents) {
        for (const result of results) {
          result.truncated ||= result.open;
        }
      }
      continue;
    }
    const children: string[] = [];
    for (const dirent of sortDirents(dirents)) {
      if (shouldStop()) {
        break;
      }
      visited += 1;
      const browserPath = dir ? `${dir}/${dirent.name}` : dirent.name;
      const folded = foldSearchCase(browserPath).normalize("NFC");
      for (const result of results) {
        if (!result.open) {
          continue;
        }
        if (contents) {
          if (
            dirent.isFile &&
            dirent.size > 0 &&
            dirent.size <= WORKSPACE_PREVIEW_MAX_BYTES &&
            !folded.includes(result.query)
          ) {
            result.candidates.push({ browserPath, dirent });
          }
        } else if (folded.includes(result.query)) {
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
          children.push(browserPath);
        }
      }
    }
    if (contents) {
      const deadline = performance.timeOrigin + now + budget;
      for (const result of results) {
        if (result.candidates.length) {
          await searchFolderText(contentRoot, result, deadline, relevance, assertCurrent);
          assertCurrent?.();
          result.candidates.length = 0;
        }
      }
    }
    pending.push(...children);
  }
  return results.map(({ entries, truncated }) => ({ entries, truncated }));
}

async function searchFolderText(
  rootDir: string | undefined,
  result: SearchResult,
  deadline: number,
  relevance?: ReadonlyMap<string, SessionFileRelevance>,
  assertCurrent?: () => void,
) {
  const { candidates, entries, query } = result;
  const controller = new AbortController();
  try {
    for (let offset = 0; offset < candidates.length; offset += TEXT_SEARCH_BATCH_SIZE) {
      const remaining = deadline - (performance.timeOrigin + performance.now());
      if (!rootDir || remaining <= 0 || entries.length >= MAX_SEARCH_ENTRIES) {
        result.truncated = true;
        return;
      }
      const batch = candidates.slice(offset, offset + TEXT_SEARCH_BATCH_SIZE);
      const reply = await withTimeout(
        runFsSafeFilesystemTask(
          {
            type: "search-workspace-text",
            nativeMode: getFsSafeNativeConfig().mode,
            rootDir,
            paths: batch.map(({ browserPath }) => literalHomeRelativePath(browserPath)),
            query,
            maxBytes: WORKSPACE_PREVIEW_MAX_BYTES,
            deadline,
          },
          {
            signal: controller.signal,
            ...(assertCurrent ? { beforeDispatch: assertCurrent } : {}),
          },
        ),
        remaining,
      );
      assertFsSafeFilesystemSuccess(reply);
      if (reply.retryable || reply.matches?.length !== batch.length) {
        result.truncated = true;
        return;
      }
      result.truncated ||= Boolean(reply.truncated);
      for (const [index, match] of reply.matches.entries()) {
        if (!match) {
          continue;
        }
        if (entries.length >= MAX_SEARCH_ENTRIES) {
          result.truncated = true;
          return;
        }
        const { browserPath, dirent } = batch[index]!;
        const entry = toWorkspaceBrowserEntry(browserPath, dirent, relevance);
        if (entry) {
          entries.push({ ...entry, match });
        }
      }
    }
  } catch {
    controller.abort();
    result.truncated = true;
  }
}
