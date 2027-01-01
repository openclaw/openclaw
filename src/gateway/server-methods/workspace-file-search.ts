import path from "node:path";
import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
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
  type WorkspaceRoot,
} from "./workspace-fs.js";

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

export async function searchWorkspaceEntries(
  readRoot: string | WorkspaceRoot,
  searches: readonly string[],
  relevance?: ReadonlyMap<string, SessionFileRelevance>,
  assertCurrent?: () => void,
  options?: { contents?: { deadline: number } },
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
  const contents = options?.contents !== undefined;
  const contentDeadline = options?.contents?.deadline ?? 0;
  const contentRoot =
    typeof readRoot === "string" ? readRoot : "access" in readRoot ? undefined : readRoot.rootReal;
  const pending: string[] = [""];
  while (pending.length > 0) {
    if (shouldStop()) {
      break;
    }
    const dir = pending.shift()!;
    const dirents = await listWorkspacePath(readRoot, dir, assertCurrent);
    if (!dirents) {
      if (contents) {
        for (const result of results) {
          result.truncated ||= result.open;
        }
      }
      continue;
    }
    const children: string[] = [];
    const contentCandidates: { browserPath: string; dirent: (typeof dirents)[number] }[] = [];
    for (const dirent of sortDirents(dirents)) {
      if (shouldStop()) {
        break;
      }
      visited += 1;
      const browserPath = dir ? `${dir}/${dirent.name}` : dirent.name;
      const folded = foldSearchCase(browserPath).normalize("NFC");
      let unmatched = false;
      for (const result of results) {
        if (result.open && folded.includes(result.query)) {
          const entry = contents
            ? undefined
            : toWorkspaceBrowserEntry(browserPath, dirent, relevance);
          if (entry) {
            result.entries.push(entry);
          }
        } else if (result.open) {
          unmatched = true;
        }
      }
      if (
        contents &&
        unmatched &&
        dirent.isFile &&
        dirent.size > 0 &&
        dirent.size <= WORKSPACE_PREVIEW_MAX_BYTES
      ) {
        contentCandidates.push({ browserPath, dirent });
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
    if (contentCandidates.length > 0) {
      const queries = results.map((result) => result.query);
      assertCurrent?.();
      const found = contentRoot
        ? await searchFolderText(
            contentRoot,
            contentCandidates.map(({ browserPath }) => browserPath),
            queries,
            contentDeadline,
            assertCurrent,
          )
        : undefined;
      assertCurrent?.();
      if (performance.timeOrigin + performance.now() >= contentDeadline) {
        pending.length = 0;
        children.length = 0;
        for (const result of results) {
          result.truncated ||= result.open;
        }
      }
      for (const [index, { browserPath, dirent }] of contentCandidates.entries()) {
        const matches = found?.[index];
        const pathFolded = foldSearchCase(browserPath).normalize("NFC");
        for (const [resultIndex, result] of results.entries()) {
          if (pathFolded.includes(result.query)) {
            continue;
          }
          if (matches === undefined) {
            result.truncated = true;
            continue;
          }
          const match = matches[resultIndex];
          if (!match) {
            continue;
          }
          if (result.entries.length >= MAX_SEARCH_ENTRIES) {
            result.truncated = true;
            continue;
          }
          const entry = toWorkspaceBrowserEntry(browserPath, dirent, relevance);
          if (entry) {
            result.entries.push({ ...entry, match });
          }
        }
      }
    }
    pending.push(...children);
  }
  return results.map(({ entries, truncated }) => ({ entries, truncated }));
}

async function searchFolderText(
  rootDir: string,
  paths: string[],
  queries: string[],
  deadline: number,
  assertCurrent?: () => void,
) {
  const remaining = deadline - (performance.timeOrigin + performance.now());
  if (!Number.isFinite(remaining) || remaining <= 0) {
    return undefined;
  }
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), remaining);
  abortTimer.unref?.();
  try {
    const reply = await withTimeout(
      runFsSafeFilesystemTask(
        {
          type: "search-workspace-text",
          nativeMode: getFsSafeNativeConfig().mode,
          rootDir,
          paths: paths.map(literalHomeRelativePath),
          queries,
          maxBytes: WORKSPACE_PREVIEW_MAX_BYTES,
          workspaceKey: path.resolve(rootDir),
          deadline,
        },
        { signal: controller.signal, ...(assertCurrent ? { beforeDispatch: assertCurrent } : {}) },
      ),
      remaining,
    );
    assertFsSafeFilesystemSuccess(reply);
    if (reply.retryable || !reply.matches || !reply.failed) {
      return undefined;
    }
    const found: ({ line: number; text: string }[] | undefined)[] = paths.map(() => []);
    for (const file of reply.failed) {
      found[file] = undefined;
    }
    for (const { file, query, line, text } of reply.matches) {
      const matches = found[file];
      if (matches) {
        matches[query] = { line, text };
      }
    }
    return found;
  } catch {
    return undefined;
  } finally {
    clearTimeout(abortTimer);
  }
}
