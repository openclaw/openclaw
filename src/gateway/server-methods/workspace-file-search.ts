import type {
  SessionFileBrowserEntry,
  SessionFileRelevance,
} from "../../../packages/gateway-protocol/src/index.js";
import { detectMime } from "@openclaw/media-core/mime";
import { foldSearchCase } from "../../shared/search-case.js";
import { runTasksWithConcurrency } from "../../utils/run-with-concurrency.js";
import { WORKSPACE_PREVIEW_MAX_BYTES } from "../workspace-file-limits.js";
import {
  decodeUtf8Strict,
  isDetectedTextMime,
  listWorkspacePath,
  openWorkspaceRoot,
  readWorkspaceFile,
  sortDirents,
  toWorkspaceBrowserEntry,
  type WorkspaceRoot,
} from "./workspace-fs.js";

export const MAX_SEARCH_ENTRIES = 500;
const MAX_SEARCH_VISITED_ENTRIES = 5_000;
const CONTENT_SEARCH_CONCURRENCY = 16;
const MAX_MATCH_SNIPPET_CHARS = 160;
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
  options?: { contents?: boolean },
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
  const contents = options?.contents === true;
  let contentRoot: WorkspaceRoot | undefined;
  const openContentRoot = async () =>
    typeof readRoot === "string" ? await openWorkspaceRoot(readRoot) : readRoot;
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
    if (contentCandidates.length > 0 && (contentRoot ??= await openContentRoot())) {
      const root = contentRoot;
      const queries = results.map((result) => result.query);
      assertCurrent?.();
      const { results: found } = await runTasksWithConcurrency({
        limit: CONTENT_SEARCH_CONCURRENCY,
        errorMode: "stop",
        throwOnError: true,
        tasks: contentCandidates.map(({ browserPath }) => async () => {
          const read = await readWorkspaceFile(root, browserPath, {
            maxBytes: WORKSPACE_PREVIEW_MAX_BYTES,
          });
          if (read === undefined) {
            return undefined;
          }
          const text = read === "too-large" ? undefined : decodeUtf8Strict(read.buffer);
          if (text === undefined || read === "too-large") {
            return [];
          }
          const mimeType = await detectMime({ buffer: read.buffer });
          return mimeType && !isDetectedTextMime(mimeType) ? [] : findContentMatches(text, queries);
        }),
      });
      assertCurrent?.();
      for (const [index, { browserPath, dirent }] of contentCandidates.entries()) {
        const matches = found[index];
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

const LINE_BREAK = /\r\n|\r|\n/g;

function findContentMatches(text: string, queries: readonly string[]) {
  const folded = foldSearchCase(text).normalize("NFC");
  return queries.map((query) => {
    const index = folded.indexOf(query);
    if (index < 0) {
      return undefined;
    }
    let line = 1;
    let lineStart = 0;
    for (const lineBreak of folded.slice(0, index).matchAll(LINE_BREAK)) {
      line += 1;
      lineStart = lineBreak.index + lineBreak[0].length;
    }
    const original = text.normalize("NFC").split(LINE_BREAK)[line - 1] ?? "";
    const foldedPrefixLength = (length: number) =>
      foldSearchCase(original.slice(0, length)).normalize("NFC").length;
    let low = 0;
    let high = original.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (foldedPrefixLength(middle + 1) > index - lineStart) {
        high = middle;
      } else {
        low = middle + 1;
      }
    }
    const column = low;
    const start = Math.max(0, column - MAX_MATCH_SNIPPET_CHARS / 2);
    const end = start + MAX_MATCH_SNIPPET_CHARS;
    const snippet = original.slice(start, end).replace(/\s+/g, " ").trim();
    return { line, text: `${start > 0 ? "…" : ""}${snippet}${end < original.length ? "…" : ""}` };
  });
}
