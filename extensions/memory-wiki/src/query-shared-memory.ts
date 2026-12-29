import path from "node:path";
import { filterMemorySearchHitsBySessionVisibility } from "@openclaw/memory-core/session-search-visibility-api.js";
import {
  getActiveMemorySearchManager,
  type MemoryCallerContext,
  type MemoryCitation,
  type MemoryReference,
} from "openclaw/plugin-sdk/memory-host-search";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import type { OpenClawConfig } from "../api.js";
import {
  memoryReferenceLookup,
  resolveActiveMemoryAgentId,
  usesNativeMemoryProvider,
  withActiveMemoryProvider,
} from "./query-memory-provider.js";

type ConversationRecallContext = NonNullable<OpenClawPluginToolContext["conversationRecall"]>;

type SharedMemoryResultSource =
  | { corpus: "memory"; path: string; reference?: never; lookup?: never }
  | { corpus: "memory"; path?: never; reference: MemoryReference; lookup: string };

export type SharedMemorySearchResult<M extends string> = {
  title: string;
  kind: "memory";
  score: number;
  snippet: string;
  startLine?: number;
  endLine?: number;
  memorySource?: string;
  searchMode: M;
  citation?: string;
  citations?: MemoryCitation[];
} & SharedMemoryResultSource;

export type SharedMemoryPage = {
  title: string;
  kind: "memory";
  content: string;
  fromLine: number;
  lineCount: number;
  truncated?: boolean;
  citations?: MemoryCitation[];
} & SharedMemoryResultSource;

export function normalizeLookupKey(value: string): string {
  const normalized = value.trim().replace(/\\/g, "/");
  return normalized.endsWith(".md") ? normalized : normalized.replace(/\/+$/, "");
}

export function shouldEnforceSessionVisibility(params: {
  agentId?: string;
  agentSessionKey?: string;
  sandboxed?: boolean;
}): boolean {
  return (
    params.sandboxed === true ||
    Boolean(params.agentSessionKey?.trim()) ||
    Boolean(params.agentId?.trim())
  );
}

async function resolveActiveMemoryManager(params: {
  appConfig?: OpenClawConfig;
  agentId?: string;
  agentSessionKey?: string;
}) {
  const agentId = resolveActiveMemoryAgentId(params);
  if (!params.appConfig || !agentId) {
    return null;
  }
  try {
    const { manager } = await getActiveMemorySearchManager({
      cfg: params.appConfig,
      agentId,
    });
    return manager;
  } catch {
    return null;
  }
}

function buildMemoryManagerContractError(method: "search" | "readFile"): Error {
  return new Error(
    `The active memory plugin's search manager does not implement ${method}() from the MemorySearchManager contract. ` +
      `Set search.backend to "local" for wiki-only access, or use a memory plugin that implements the contract.`,
  );
}

function buildMemorySearchTitle(resultPath: string): string {
  const basename = path.basename(resultPath, path.extname(resultPath));
  return basename.length > 0 ? basename : resultPath;
}

export type SharedMemorySearchParams = {
  appConfig?: OpenClawConfig;
  agentId?: string;
  agentSessionKey?: string;
  sandboxed?: boolean;
  conversationRecall?: ConversationRecallContext;
  memoryContext?: MemoryCallerContext;
  signal?: AbortSignal;
  query: string;
  onUnavailable?: (message: string, failed: boolean) => void;
};

export type SharedMemorySearchOptions<M extends string> = {
  maxResults: number;
  mode: M;
  protectedSessionRecall: boolean;
};

export async function searchSharedMemory<M extends string>(
  params: SharedMemorySearchParams,
  options: SharedMemorySearchOptions<M>,
): Promise<SharedMemorySearchResult<M>[]> {
  if (await usesNativeMemoryProvider(params)) {
    return await withActiveMemoryProvider(params, async ({ provider, error }) => {
      if (!provider) {
        if (error) {
          params.onUnavailable?.(error, false);
        }
        return [];
      }
      const page = await provider.search({
        query: params.query,
        maxResults: options.maxResults,
        ...(options.protectedSessionRecall ? { sources: ["sessions" as const] } : {}),
      });
      if (!page.coverage && !page.hits.length && page.warning) {
        params.onUnavailable?.(page.warning, false);
      }
      return page.hits.map((result) => {
        const citation = result.citations?.[0];
        const hit: SharedMemorySearchResult<M> = {
          corpus: "memory",
          reference: result.reference,
          lookup: memoryReferenceLookup(result.reference),
          title: citation?.label ?? result.reference.id,
          kind: "memory",
          score: result.score ?? 0,
          snippet: result.excerpt,
          startLine: citation?.startLine,
          endLine: citation?.endLine,
          memorySource: result.source,
          searchMode: options.mode,
        };
        if (citation) {
          hit.citation = citation.label;
        }
        if (result.citations) {
          hit.citations = result.citations;
        }
        return hit;
      });
    }).catch((error: unknown) => {
      params.signal?.throwIfAborted();
      params.memoryContext?.signal?.throwIfAborted();
      params.memoryContext?.assertCurrent();
      if (!params.onUnavailable || (error instanceof Error && error.name === "AbortError")) {
        throw error;
      }
      params.onUnavailable(String(error), true);
      return [];
    });
  }
  const sharedMemoryManager = await resolveActiveMemoryManager(params);
  if (sharedMemoryManager && typeof sharedMemoryManager.search !== "function") {
    throw buildMemoryManagerContractError("search");
  }
  let rawMemoryResults = sharedMemoryManager
    ? await sharedMemoryManager.search(params.query, {
        maxResults: options.maxResults,
        ...(params.signal ? { signal: params.signal } : {}),
        ...(options.protectedSessionRecall
          ? { sources: ["sessions" as const], sessionKey: params.agentSessionKey }
          : {}),
      })
    : [];
  if (
    params.appConfig &&
    shouldEnforceSessionVisibility(params) &&
    (params.conversationRecall || rawMemoryResults.some((hit) => hit.source === "sessions"))
  ) {
    rawMemoryResults = await filterMemorySearchHitsBySessionVisibility({
      cfg: params.appConfig,
      agentId: params.agentId,
      requesterSessionKey: params.agentSessionKey,
      sandboxed: params.sandboxed === true,
      hits: rawMemoryResults,
      conversationRecall: params.conversationRecall,
      trustedAgentScope: !params.agentSessionKey && Boolean(params.agentId?.trim()),
    });
  }
  return rawMemoryResults.map((result) => {
    const hit: SharedMemorySearchResult<M> = {
      corpus: "memory",
      path: result.path,
      title: buildMemorySearchTitle(result.path),
      kind: "memory",
      score: result.score,
      snippet: result.snippet,
      startLine: result.startLine,
      endLine: result.endLine,
      memorySource: result.source,
      searchMode: options.mode,
    };
    if (result.citation) {
      hit.citation = result.citation;
    }
    return hit;
  });
}

export type SharedMemoryReadParams = Omit<SharedMemorySearchParams, "query"> & {
  lookup: string;
  fromLine: number;
  lineCount: number;
};

export async function readSharedMemoryPage(
  params: SharedMemoryReadParams,
  reference: MemoryReference | null,
): Promise<SharedMemoryPage | null> {
  if (reference) {
    return await withActiveMemoryProvider(params, async ({ provider }) => {
      if (!provider) {
        return null;
      }
      const result = await provider.get({
        reference,
        from: params.fromLine,
        lines: params.lineCount,
      });
      if (result.status === "not_found") {
        return null;
      }
      return {
        corpus: "memory" as const,
        reference: result.reference,
        lookup: memoryReferenceLookup(result.reference),
        citations: result.citations,
        title: result.citations?.[0]?.label ?? result.reference.id,
        kind: "memory" as const,
        content: result.text,
        fromLine: result.from ?? params.fromLine,
        lineCount: result.lines ?? params.lineCount,
        truncated: result.truncated,
      };
    });
  }
  if (await usesNativeMemoryProvider(params)) {
    return null;
  }
  const { fromLine, lineCount } = params;
  const manager = await resolveActiveMemoryManager(params);
  if (!manager) {
    return null;
  }
  if (typeof manager.readFile !== "function") {
    throw buildMemoryManagerContractError("readFile");
  }

  const normalized = normalizeLookupKey(params.lookup);
  const relPath = normalized.endsWith(".md") ? normalized : `${normalized}.md`;
  if (
    params.appConfig &&
    shouldEnforceSessionVisibility(params) &&
    relPath.startsWith("sessions/")
  ) {
    const visible = await filterMemorySearchHitsBySessionVisibility({
      cfg: params.appConfig,
      agentId: params.agentId,
      requesterSessionKey: params.agentSessionKey,
      sandboxed: params.sandboxed === true,
      conversationRecall: params.conversationRecall,
      trustedAgentScope: !params.agentSessionKey && Boolean(params.agentId?.trim()),
      hits: [
        { path: relPath, startLine: 1, endLine: 1, score: 0, snippet: "", source: "sessions" },
      ],
    });
    if (visible.length === 0) {
      return null;
    }
  }
  const result = await manager.readFile({ relPath, from: fromLine, lines: lineCount });
  return result.status === "not_found"
    ? null
    : {
        corpus: "memory",
        path: result.path,
        title: buildMemorySearchTitle(result.path),
        kind: "memory",
        content: result.text,
        fromLine,
        lineCount,
      };
}
