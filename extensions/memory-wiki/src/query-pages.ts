import path from "node:path";
import { runTasksWithConcurrency } from "openclaw/plugin-sdk/concurrency-runtime";
import { FsSafeError, root as fsRoot } from "openclaw/plugin-sdk/security-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { listMemoryWikiPagePaths } from "./bounded-walk.js";
import { scanWikiPageSummary } from "./markdown.js";
import {
  type QueryableWikiPage,
  sortWikiSearchResults,
  toWikiSearchResult,
  type WikiSearchMode,
  type WikiSearchResult,
} from "./query-scoring.js";
import { WIKI_PAGE_GROUPS } from "./wiki-page-kinds.js";

const QUERY_PAGE_READ_CONCURRENCY = 16;

const WIKI_SCAN_CHECKPOINT_PAGES = 64;

export const WIKI_SCAN_YIELD = "yield";

export type WikiPageVisibility = { scopedAgentId: string };

export type WikiPageReadScope = {
  rootDir: string;
  relativePaths?: string[];
  excludePaths?: string[];
  visibility: WikiPageVisibility | null;
};

export type WikiPageKey = Pick<QueryableWikiPage, "relativePath" | "id">;

export type WikiPageReadTask =
  | { select: "list"; rootDir: string; excludePaths?: string[] }
  | ({ rootDir: string; relativePaths: string[]; visibility: WikiPageVisibility | null } & (
      | { select: "search"; query: string; mode: WikiSearchMode; maxResults: number }
      | { select: "keys" }
      | { select: "page" }
    ));

export type WikiPageReadResult =
  | { select: "list"; relativePaths: string[] }
  | { select: "search"; results: WikiSearchResult[]; readPages: number }
  | { select: "keys"; keys: WikiPageKey[]; readPages: number }
  | { select: "page"; page: QueryableWikiPage | null }
  | { select: "refused"; code: FsSafeError["code"]; message: string };

type WikiPageReadCancellation = Pick<AbortSignal, "throwIfAborted">;

type WikiPageReadYield = () => Promise<boolean>;

async function listWikiMarkdownFiles(rootDir: string): Promise<string[]> {
  const files = await Promise.all(
    WIKI_PAGE_GROUPS.map(({ dir }) => listMemoryWikiPagePaths(rootDir, dir)),
  );
  return files.flat().toSorted((left, right) => left.localeCompare(right));
}

export function excludeWikiPagePaths(relativePaths: string[], excludePaths?: string[]): string[] {
  if (!excludePaths?.length) {
    return relativePaths;
  }
  const excluded = new Set(excludePaths);
  return relativePaths.filter((relativePath) => !excluded.has(relativePath));
}

async function readQueryableWikiPagesByPaths<T>(
  rootDir: string,
  files: string[],
  project: (page: QueryableWikiPage) => T | null,
  signal?: WikiPageReadCancellation,
): Promise<T[]> {
  signal?.throwIfAborted();
  if (files.length === 0) {
    return [];
  }
  const vault = await fsRoot(rootDir, { hardlinks: "allow", maxBytes: Infinity });
  const { results } = await runTasksWithConcurrency({
    tasks: files.map((relativePath) => async () => {
      signal?.throwIfAborted();
      const absolutePath = path.join(rootDir, relativePath);
      try {
        const raw = await vault.readText(relativePath);
        signal?.throwIfAborted();
        const scan = scanWikiPageSummary({ absolutePath, relativePath, raw, includeLinks: false });
        return scan.status === "valid" ? project({ ...scan.page, raw, parsed: scan.parsed }) : null;
      } catch (error) {
        if (
          error instanceof FsSafeError &&
          (error.code === "not-found" || error.code === "not-file")
        ) {
          return null;
        }
        throw error;
      }
    }),
    limit: QUERY_PAGE_READ_CONCURRENCY,
    errorMode: "stop",
    throwOnError: true,
  });
  return results.filter((result): result is T => result !== null);
}

export function isWikiPageVisible(page: QueryableWikiPage, visibility: WikiPageVisibility | null) {
  if (!visibility) {
    return true;
  }
  return (
    (page.sourceType !== "memory-bridge" &&
      page.sourceType !== "memory-bridge-events" &&
      page.bridgeAgentIds.length === 0) ||
    (visibility.scopedAgentId.length > 0 &&
      page.bridgeAgentIds.some(
        (agentId) => normalizeLowercaseStringOrEmpty(agentId) === visibility.scopedAgentId,
      ))
  );
}

type WikiPageReadSelection<Task extends WikiPageReadTask> = Extract<
  WikiPageReadResult,
  { select: Task["select"] }
>;

export function readWikiPagesTask<Task extends WikiPageReadTask>(
  task: Task,
  signal?: WikiPageReadCancellation,
  shouldYield?: WikiPageReadYield,
): Promise<WikiPageReadSelection<Task>> {
  // SAFETY: Every branch below returns the variant named by the task's `select`.
  return runWikiPageReadTask(task, signal, shouldYield) as Promise<WikiPageReadSelection<Task>>;
}

async function runWikiPageReadTask(
  task: WikiPageReadTask,
  signal?: WikiPageReadCancellation,
  shouldYield?: WikiPageReadYield,
): Promise<Exclude<WikiPageReadResult, { select: "refused" }>> {
  signal?.throwIfAborted();
  if (task.select === "list") {
    const files = await listWikiMarkdownFiles(task.rootDir);
    return { select: "list", relativePaths: excludeWikiPagePaths(files, task.excludePaths) };
  }
  const { relativePaths } = task;
  const visible = (page: QueryableWikiPage) =>
    isWikiPageVisible(page, task.visibility) ? page : null;
  if (task.select === "search" || task.select === "keys") {
    let results: WikiSearchResult[] = [];
    const keys: WikiPageKey[] = [];
    let readPages = 0;
    while (readPages < relativePaths.length) {
      if (readPages > 0 && shouldYield && (await shouldYield())) {
        break;
      }
      const segment = relativePaths.slice(readPages, readPages + WIKI_SCAN_CHECKPOINT_PAGES);
      if (task.select === "search") {
        const found = await readQueryableWikiPagesByPaths(
          task.rootDir,
          segment,
          (page) => {
            if (!visible(page)) {
              return null;
            }
            const result = toWikiSearchResult(page, task.query, task.mode);
            return result.score > 0 ? result : null;
          },
          signal,
        );
        results = sortWikiSearchResults([...results, ...found]).slice(0, task.maxResults);
      } else {
        const found = await readQueryableWikiPagesByPaths(
          task.rootDir,
          segment,
          (page) => (visible(page) ? { relativePath: page.relativePath, id: page.id } : null),
          signal,
        );
        keys.push(...found);
      }
      readPages += segment.length;
    }
    return task.select === "search"
      ? { select: "search", results, readPages }
      : { select: "keys", keys, readPages };
  }
  const pages = await readQueryableWikiPagesByPaths(
    task.rootDir,
    relativePaths.slice(0, 1),
    visible,
    signal,
  );
  return { select: "page", page: pages[0] ?? null };
}
