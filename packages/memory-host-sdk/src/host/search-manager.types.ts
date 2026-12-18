import type { OpenClawConfig } from "./openclaw-runtime-config.js";
import type { MemorySearchDeadlineControlOptions } from "./search-deadline-control.js";
import type {
  MemoryEmbeddingProbeResult,
  MemoryProviderStatus,
  MemoryReadResult,
  MemorySearchResult,
  MemorySearchRuntimeDebug,
  MemorySource,
  MemorySyncParams,
} from "./types.js";

export type MemoryCliSearchParams = {
  manager: MemorySearchManager;
  cfg: OpenClawConfig;
  agentId: string;
  query: string;
  maxResults?: number;
  minScore?: number;
  assertCurrent?: () => void;
};

export interface MemorySearchManager {
  search(
    query: string,
    opts?: {
      maxResults?: number;
      minScore?: number;
      sessionKey?: string;
      lexicalOnly?: boolean;
      activeProjectKeys?: string[];
      onDebug?: (debug: MemorySearchRuntimeDebug) => void;
      onPartialResults?: (results: MemorySearchResult[] | null) => void;
      sources?: MemorySource[];
      signal?: AbortSignal;
    } & MemorySearchDeadlineControlOptions,
  ): Promise<MemorySearchResult[]>;
  listTriggerCandidates?(opts?: {
    limit?: number;
    activeProjectKeys?: string[];
  }): Promise<MemorySearchResult[]>;
  listCuratedProjectCandidates?(opts: {
    activeProjectKeys: string[];
    limit?: number;
  }): Promise<MemorySearchResult[]>;
  readFile(params: { relPath: string; from?: number; lines?: number }): Promise<MemoryReadResult>;
  /** @deprecated Prefer statusAsync when available to keep storage reads off the caller thread. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  status(): MemoryProviderStatus;
  statusAsync?(options?: { includeCounts?: boolean }): Promise<MemoryProviderStatus>;
  sync?(params?: MemorySyncParams): Promise<void>;
  getCachedEmbeddingAvailability?(): MemoryEmbeddingProbeResult | null;
  probeEmbeddingAvailability(options?: {
    signal?: AbortSignal;
  }): Promise<MemoryEmbeddingProbeResult>;
  probeVectorStoreAvailability?(): Promise<boolean>;
  probeVectorAvailability(options?: { signal?: AbortSignal }): Promise<boolean>;
  close?(): Promise<void>;
}
