import type { MemoryRecallData, MemoryRetrievalIndexState } from "./manager-retrieval-read.js";
import type { SearchRowResult } from "./manager-search-shared.js";
import type { MemorySourceFilter } from "./source-filter.js";

export type MemoryKeywordWorkerQuery = {
  body: {
    ftsTable: string;
    /** Probe query (per-term under the lexical-priority profile). */
    query: string;
    /**
     * Original user query for fallback-boost matchers. Absent = use `query`
     * (current behavior).
     */
    rankingQuery?: string;
    ftsTokenizer?: "unicode61" | "trigram";
    limit: number;
    snippetMaxChars: number;
    sourceFilter: MemorySourceFilter;
    boostFallbackRanking?: boolean;
    matchAny?: boolean;
  };
  path: {
    pathFtsTable: string;
    /** Probe query (per-term under the lexical-priority profile). */
    query: string;
    /**
     * Original user query for exact-path specificity/candidate routing.
     * Absent = use `query` (current behavior).
     */
    exactPathQuery?: string;
    exactPathLimit?: number;
    ftsTokenizer?: "unicode61" | "trigram";
    limit: number;
    snippetMaxChars: number;
    sourceFilter: MemorySourceFilter;
  };
  /**
   * Worker-boundary serialized fallback decision. Optional with "current"
   * defaults so older callers/requests stay behavior-identical. Only the
   * keyword worker's own mechanism crosses this boundary; vector-score gating
   * and BM25 scaling are applied by the caller that owns fusion.
   */
  ranking?: {
    legacyKeywordFallback?: boolean;
  };
  includeRecallMetadata?: boolean;
};

export type MemoryVectorWorkerQuery = {
  providerModel: string;
  providerModelAliases?: string[];
  sourceFilter: MemorySourceFilter;
  queryVec: number[];
  limit: number;
  snippetMaxChars: number;
  candidateIds?: string[];
};

export type ExactPathSpecificity = 0 | 1 | 2 | 3;

export type BodyKeywordSearchResult = SearchRowResult & {
  textScore: number;
  hasBodyMatch: true;
  displaySnippet?: string;
};

export type PathKeywordSearchResult = SearchRowResult & {
  textScore: 0;
  pathScore: number;
  exactPathSpecificity: ExactPathSpecificity;
  hasBodyMatch: false;
};

type QueryResult<T> = { rows: T; error?: string };

export type MemoryKeywordWorkerResult = {
  kind: "keyword";
  indexState?: MemoryRetrievalIndexState;
  recallData?: MemoryRecallData;
  body: QueryResult<BodyKeywordSearchResult[]>;
  path: QueryResult<PathKeywordSearchResult[]>;
  /**
   * Per-term probe failures under `lexical-priority`. Kept apart from
   * `body.error`/`path.error` so a failed supplemental probe cannot discard the
   * strict match or sibling probes that succeeded.
   */
  supplemental?: { errors: string[] };
};
