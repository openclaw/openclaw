import { resolveSessionAgentIdStrict } from "openclaw/plugin-sdk/agent-scope-runtime";
import { resolveIntegerOption } from "openclaw/plugin-sdk/number-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { OpenClawConfig } from "../api.js";
import { loadMemoryWikiCompiledCache } from "./compiled-cache.js";
import type { ResolvedMemoryWikiConfig, WikiSearchBackend, WikiSearchCorpus } from "./config.js";
import {
  isMemoryReferenceLookup,
  parseMemoryReferenceLookup,
  resolveActiveMemoryAgentId,
  usesNativeMemoryProvider,
} from "./query-memory-provider.js";
import { resolveQueryableWikiPageForLookup } from "./query-page-lookup.js";
import {
  isWikiPageVisible,
  readWikiPagesTask,
  type WikiPageReadScope,
  type WikiPageVisibility,
} from "./query-pages.js";
import { readMemoryWikiPages } from "./query-reader.js";
import {
  buildDigestCandidatePaths,
  buildWikiResultMetadata,
  type QueryableWikiPage,
  sortWikiSearchResults,
  type WikiResultMetadata,
  type WikiResultSource,
  type WikiSearchMode,
  type WikiSearchResult,
} from "./query-scoring.js";
import {
  readSharedMemoryPage,
  searchSharedMemory,
  shouldEnforceSessionVisibility,
  type SharedMemorySearchParams,
} from "./query-shared-memory.js";
import { initializeMemoryWikiVault } from "./vault.js";

type WikiGetResult = WikiResultMetadata & {
  content: string;
  fromLine: number;
  lineCount: number;
  totalLines?: number;
  truncated?: boolean;
} & WikiResultSource;

type QuerySearchOverrides = {
  searchBackend?: WikiSearchBackend;
  searchCorpus?: WikiSearchCorpus;
};

type WikiQueryParams = Omit<SharedMemorySearchParams, "query"> &
  QuerySearchOverrides & {
    config: ResolvedMemoryWikiConfig;
  };

function resolveWikiPageVisibility(params: {
  config: ResolvedMemoryWikiConfig;
  appConfig?: OpenClawConfig;
  agentId?: string;
  agentSessionKey?: string;
  sandboxed?: boolean;
}): WikiPageVisibility | null {
  if (params.sandboxed !== true && params.config.bridge.ownership !== "owner") {
    return null;
  }
  const sessionKey = params.agentSessionKey?.trim();
  const scopedAgentId = normalizeLowercaseStringOrEmpty(
    params.agentId?.trim() ||
      (params.appConfig && sessionKey
        ? resolveSessionAgentIdStrict({ sessionKey, config: params.appConfig })
        : undefined),
  );
  return { scopedAgentId };
}

function shouldUseSharedMemory(config: ResolvedMemoryWikiConfig): boolean {
  return (
    config.search.backend === "shared" &&
    (config.search.corpus === "memory" || config.search.corpus === "all")
  );
}

function assertSessionVisibilityAppConfig(params: {
  config: ResolvedMemoryWikiConfig;
  appConfig?: OpenClawConfig;
  agentId?: string;
  agentSessionKey?: string;
  sandboxed?: boolean;
  operation: string;
}): void {
  if (
    shouldUseSharedMemory(params.config) &&
    shouldEnforceSessionVisibility(params) &&
    !params.appConfig
  ) {
    throw new Error(
      `${params.operation} requires appConfig to enforce session visibility for session-bound shared memory calls.`,
    );
  }
}

function shouldSearchWiki(config: ResolvedMemoryWikiConfig): boolean {
  return config.search.corpus === "wiki" || config.search.corpus === "all";
}

function shouldSearchSharedMemory(
  config: ResolvedMemoryWikiConfig,
  appConfig?: OpenClawConfig,
): boolean {
  return shouldUseSharedMemory(config) && appConfig !== undefined;
}

function applySearchOverrides(
  config: ResolvedMemoryWikiConfig,
  overrides?: QuerySearchOverrides,
): ResolvedMemoryWikiConfig {
  if (!overrides?.searchBackend && !overrides?.searchCorpus) {
    return config;
  }
  return {
    ...config,
    search: {
      backend: overrides.searchBackend ?? config.search.backend,
      corpus: overrides.searchCorpus ?? config.search.corpus,
    },
  };
}

async function readWikiPage(
  rootDir: string,
  relativePath: string,
  visibility: WikiPageVisibility | null,
  signal?: AbortSignal,
): Promise<QueryableWikiPage | null> {
  const { page } = await readWikiPagesTask(
    { rootDir, relativePaths: [relativePath], visibility, select: "page" },
    signal,
  );
  return page;
}

async function listWikiPages(rootDir: string, signal?: AbortSignal): Promise<string[]> {
  return (await readWikiPagesTask({ select: "list", rootDir }, signal)).relativePaths;
}

export async function readMemoryWikiPageByLookup(
  rootDir: string,
  lookup: string,
  options: {
    visibility?: WikiPageVisibility | null;
    relativePaths?: string[];
    signal?: AbortSignal;
  } = {},
): Promise<QueryableWikiPage | null> {
  const { page } = await readMemoryWikiPages(
    {
      rootDir,
      visibility: options.visibility ?? null,
      ...(options.relativePaths ? { relativePaths: options.relativePaths } : {}),
      select: "lookup",
      lookup,
    },
    options.signal ? { signal: options.signal } : {},
  );
  return page;
}

export async function searchMemoryWiki(
  input: WikiQueryParams & {
    query: string;
    maxResults?: number;
    mode?: WikiSearchMode;
  },
): Promise<WikiSearchResult[]> {
  input.signal?.throwIfAborted();
  const agentId = resolveActiveMemoryAgentId(input);
  const params = agentId ? { ...input, agentId } : input;
  const protectedSessionRecall = params.conversationRecall?.corpus === "sessions";
  const effectiveConfig = applySearchOverrides(
    params.config,
    protectedSessionRecall
      ? { searchBackend: params.config.search.backend, searchCorpus: "memory" }
      : params,
  );
  assertSessionVisibilityAppConfig({
    ...params,
    config: effectiveConfig,
    operation: "wiki_search",
  });
  await initializeMemoryWikiVault(
    effectiveConfig,
    params.signal ? { signal: params.signal } : undefined,
  );
  const maxResults = resolveIntegerOption(params.maxResults, 10, { min: 1 });
  const mode = params.mode ?? "auto";

  async function searchWikiCorpus(
    visibility: WikiPageVisibility | null,
  ): Promise<WikiSearchResult[]> {
    const { query, signal } = params;
    signal?.throwIfAborted();
    const snapshot = await loadMemoryWikiCompiledCache(effectiveConfig);
    const rootDir = effectiveConfig.vault.path;
    const candidatePaths = snapshot
      ? buildDigestCandidatePaths({
          snapshot,
          query,
          maxResults,
          mode,
        })
      : [];
    const search = (scope: Partial<Pick<WikiPageReadScope, "relativePaths" | "excludePaths">>) =>
      readMemoryWikiPages(
        {
          rootDir,
          visibility,
          select: "search",
          query,
          mode,
          maxResults,
          ...scope,
        },
        signal ? { signal } : {},
      );
    const { results } = await search(
      candidatePaths.length > 0 ? { relativePaths: candidatePaths } : {},
    );
    // A stale alias can turn a compiled candidate into a partial match.
    // Only live full matches can satisfy the limit without checking the body index.
    if (
      candidatePaths.length === 0 ||
      results.filter((hit) => !hit.fallbackOnly).length >= maxResults
    ) {
      return results;
    }

    const remaining = await search({ excludePaths: candidatePaths });
    return [...results, ...remaining.results];
  }

  const matches = shouldSearchWiki(effectiveConfig)
    ? await searchWikiCorpus(resolveWikiPageVisibility(params))
    : [];
  const wikiResults = matches.filter((hit) => !hit.fallbackOnly);
  params.signal?.throwIfAborted();

  const memoryResults = shouldSearchSharedMemory(effectiveConfig, params.appConfig)
    ? await searchSharedMemory(params, { maxResults, mode, protectedSessionRecall })
    : [];

  const balanceCorpora = effectiveConfig.search.corpus === "all";
  const sortedWiki = sortWikiSearchResults(wikiResults);
  const sortedMemory = sortWikiSearchResults(memoryResults);
  if (sortedWiki.length === 0) {
    return [...sortedMemory, ...sortWikiSearchResults(matches)].slice(0, maxResults);
  }
  if (!balanceCorpora || sortedMemory.length === 0) {
    return sortWikiSearchResults([...sortedWiki, ...sortedMemory]).slice(0, maxResults);
  }

  const perCorpusCap = Math.ceil(maxResults / 2);
  const selectedWiki = sortedWiki.slice(0, perCorpusCap);
  const selectedMemory = sortedMemory.slice(0, perCorpusCap);
  const selected = [...selectedWiki, ...selectedMemory];
  if (selected.length < maxResults) {
    selected.push(
      ...sortWikiSearchResults([
        ...sortedWiki.slice(selectedWiki.length),
        ...sortedMemory.slice(selectedMemory.length),
      ]).slice(0, maxResults - selected.length),
    );
  }

  return sortWikiSearchResults(selected).slice(0, maxResults);
}

export async function getMemoryWikiPage(
  input: WikiQueryParams & {
    lookup: string;
    fromLine?: number;
    lineCount?: number;
  },
): Promise<WikiGetResult | null> {
  const agentId = resolveActiveMemoryAgentId(input);
  const params = agentId ? { ...input, agentId } : input;
  const effectiveConfig = applySearchOverrides(params.config, params);
  assertSessionVisibilityAppConfig({
    ...params,
    config: effectiveConfig,
    operation: "wiki_get",
  });
  await initializeMemoryWikiVault(effectiveConfig);
  const fromLine = resolveIntegerOption(params.fromLine, 1, { min: 1 });
  const lineCount = resolveIntegerOption(params.lineCount, 200, { min: 1 });
  const sharedMemory = shouldSearchSharedMemory(effectiveConfig, params.appConfig);
  const reference =
    sharedMemory &&
    isMemoryReferenceLookup(params.lookup) &&
    (await usesNativeMemoryProvider(params))
      ? parseMemoryReferenceLookup(params.lookup)
      : null;

  if (!reference && shouldSearchWiki(effectiveConfig)) {
    const rootDir = effectiveConfig.vault.path;
    const visibility = resolveWikiPageVisibility(params);
    const digest = await loadMemoryWikiCompiledCache(effectiveConfig);
    const claimId = params.lookup.trim().replace(/^claim:/i, "");
    const digestClaimPagePath = digest?.claims.find((claim) => claim.id === claimId)?.pagePath;
    const digestLookupPage = digestClaimPagePath
      ? await readWikiPage(rootDir, digestClaimPagePath, visibility, params.signal)
      : null;
    const page =
      digestLookupPage ??
      (await resolveQueryableWikiPageForLookup({
        lookup: params.lookup,
        listFiles: () => listWikiPages(rootDir, params.signal),
        readPages: async (relativePaths) => {
          const [onlyPath] = relativePaths;
          if (onlyPath === undefined) {
            return [];
          }
          const candidate =
            relativePaths.length === 1
              ? await readWikiPage(rootDir, onlyPath, visibility, params.signal)
              : await readMemoryWikiPageByLookup(rootDir, params.lookup, {
                  visibility,
                  relativePaths,
                  ...(params.signal ? { signal: params.signal } : {}),
                });
          return candidate ? [candidate] : [];
        },
        canReadPage: (candidate) => isWikiPageVisible(candidate, visibility),
      }));
    if (page) {
      const lines = page.parsed.body.split(/\r?\n/);
      if (lines.at(-1) === "") {
        lines.pop();
      }
      const totalLines = lines.length;
      const slice = lines.slice(fromLine - 1, fromLine - 1 + lineCount).join("\n");
      const truncated = fromLine - 1 + lineCount < totalLines;

      return {
        corpus: "wiki",
        path: page.relativePath,
        title: page.title,
        kind: page.kind,
        content: slice,
        fromLine,
        lineCount,
        totalLines,
        truncated,
        ...buildWikiResultMetadata(page),
      };
    }
  }

  if (!sharedMemory) {
    return null;
  }
  return await readSharedMemoryPage({ ...params, fromLine, lineCount }, reference);
}
