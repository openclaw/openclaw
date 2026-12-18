import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import {
  createPluginRuntimeProcessEntrypoint,
  resolveRuntimeWorkerUrl,
  WorkerTaskPool,
  type WorkerTaskResponse,
} from "openclaw/plugin-sdk/process-runtime";
import { FsSafeError } from "openclaw/plugin-sdk/security-runtime";
import { resolveQueryableWikiPageByLookup } from "./query-page-lookup.js";
import {
  excludeWikiPagePaths,
  readWikiPagesTask,
  WIKI_SCAN_YIELD,
  type WikiPageKey,
  type WikiPageReadResult,
  type WikiPageReadScope,
  type WikiPageReadTask,
} from "./query-pages.js";
import {
  sortWikiSearchResults,
  type QueryableWikiPage,
  type WikiSearchMode,
  type WikiSearchResult,
} from "./query-scoring.js";

const WIKI_SCAN_CHECKPOINT_WATCHDOG_MS = MAX_TIMER_TIMEOUT_MS;

async function answerScanCheckpoint(
  _value: unknown,
  { yieldSignal }: { yieldSignal: AbortSignal },
): Promise<WorkerTaskResponse> {
  return {
    input: yieldSignal.aborted ? WIKI_SCAN_YIELD : null,
    timeoutMs: WIKI_SCAN_CHECKPOINT_WATCHDOG_MS,
  };
}

export type WikiPageScanTask = WikiPageReadScope &
  (
    | { select: "search"; query: string; mode: WikiSearchMode; maxResults: number }
    | { select: "lookup"; lookup: string }
  );

export type WikiPageScanResult =
  | { select: "search"; results: WikiSearchResult[] }
  | { select: "lookup"; page: QueryableWikiPage | null };

type WikiPagePoolTask = Exclude<WikiPageReadTask, { select: "page" }>;

const memoryWikiQueryReaderEntrypoint = createPluginRuntimeProcessEntrypoint(
  "memoryWikiQuery",
  import.meta.url,
);

let pool: WorkerTaskPool<WikiPagePoolTask, WikiPageReadResult> | undefined;

function resolvePool(): WorkerTaskPool<WikiPagePoolTask, WikiPageReadResult> {
  pool ??= new WorkerTaskPool<WikiPagePoolTask, WikiPageReadResult>({
    workerUrl: resolveRuntimeWorkerUrl(memoryWikiQueryReaderEntrypoint),
    maxWorkers: 2,
    sharedCompute: true,
  });
  return pool;
}

function estimateWikiPageReadBytes(task: WikiPagePoolTask): number {
  let chars = task.rootDir.length;
  const paths = task.select === "list" ? (task.excludePaths ?? []) : task.relativePaths;
  for (const relativePath of paths) {
    chars += relativePath.length;
  }
  if (task.select === "search") {
    chars += task.query.length;
  }
  return chars * 2;
}

async function runPoolTask<Task extends WikiPagePoolTask>(
  task: Task,
  signal: AbortSignal | undefined,
): Promise<Extract<WikiPageReadResult, { select: Task["select"] }>> {
  const result = await resolvePool().run(task, {
    inputBytes: estimateWikiPageReadBytes(task),
    ...(signal ? { signal } : {}),
    ...(task.select === "list" ? {} : { onRequest: answerScanCheckpoint }),
  });
  if (result.select === "refused") {
    throw new FsSafeError(result.code, result.message);
  }
  if (result.select !== task.select) {
    throw new Error("Invalid memory wiki page read worker result");
  }
  // SAFETY: The discriminant check above pairs the reply with the submitted task.
  return result as Extract<WikiPageReadResult, { select: Task["select"] }>;
}

export async function readMemoryWikiPages<Task extends WikiPageScanTask>(
  task: Task,
  options: { signal?: AbortSignal } = {},
): Promise<Extract<WikiPageScanResult, { select: Task["select"] }>> {
  const { rootDir, visibility } = task;
  const { signal } = options;
  const relativePaths = task.relativePaths
    ? excludeWikiPagePaths(task.relativePaths, task.excludePaths)
    : (
        await runPoolTask(
          {
            select: "list",
            rootDir,
            ...(task.excludePaths ? { excludePaths: task.excludePaths } : {}),
          },
          signal,
        )
      ).relativePaths;
  type Selection = Extract<WikiPageScanResult, { select: Task["select"] }>;
  const rest = (offset: number) => (offset === 0 ? relativePaths : relativePaths.slice(offset));
  if (task.select === "search") {
    const { query, mode, maxResults } = task;
    let results: WikiSearchResult[] = [];
    let offset = 0;
    do {
      const read = await runPoolTask(
        {
          select: "search",
          rootDir,
          visibility,
          relativePaths: rest(offset),
          query,
          mode,
          maxResults,
        },
        signal,
      );
      results = sortWikiSearchResults([...results, ...read.results]).slice(0, maxResults);
      offset += read.readPages;
    } while (offset < relativePaths.length);
    // SAFETY: This branch handles the search task, so the reply is its variant.
    return { select: "search", results } as Selection;
  }
  const keys: WikiPageKey[] = [];
  let offset = 0;
  do {
    const read = await runPoolTask(
      { select: "keys", rootDir, visibility, relativePaths: rest(offset) },
      signal,
    );
    keys.push(...read.keys);
    offset += read.readPages;
  } while (offset < relativePaths.length);
  const match = resolveQueryableWikiPageByLookup(keys, task.lookup);
  const { page } = match
    ? await readWikiPagesTask(
        { select: "page", rootDir, visibility, relativePaths: [match.relativePath] },
        signal,
      )
    : { page: null };
  // SAFETY: The only other scan task is a lookup, so the reply is its variant.
  return { select: "lookup", page } as Selection;
}

export async function closeMemoryWikiQueryReader(): Promise<void> {
  const current = pool;
  if (!current) {
    return;
  }
  try {
    await current.close();
  } finally {
    if (pool === current) {
      pool = undefined;
    }
  }
}
