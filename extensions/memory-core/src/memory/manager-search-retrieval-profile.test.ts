import {
  CURRENT_RANKING_FLAGS,
  resolveMemoryRankingFlags,
  shouldCompleteKeywordVectorScores,
  type RankingFlags,
} from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRankingFlagsForTest } from "../../../../packages/memory-host-sdk/src/host/ranking-profile.js";
import * as memoryCpuWorkerRuntime from "./manager-cpu-worker-runtime.js";
import * as memorySearchKnn from "./manager-search-knn.js";
import { MemorySearchRetrieval } from "./manager-search-retrieval.js";

type VectorRow = {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  score: number;
  snippet: string;
  source: "memory";
};

type SearchVectorMethod = (
  this: unknown,
  queryVec: number[],
  limit: number,
  sourceFilterList: string[],
  providerIdentity: { model: string; aliases: string[] },
  indexState: {
    meta: null;
    hasIndexedChunks: boolean;
    hasFtsContent: boolean;
    vectorState: { state: string };
  },
  keywordCandidateIds: string[],
  excludedSessionPaths: readonly string[],
  signal?: AbortSignal,
  ranking?: RankingFlags,
) => Promise<{ results: VectorRow[]; candidates: VectorRow[] }>;

const PRIMARY_ROWS: VectorRow[] = [
  {
    id: "primary-id",
    path: "memory/primary.md",
    startLine: 1,
    endLine: 2,
    score: 0.9,
    snippet: "primary",
    source: "memory",
  },
];

const COMPLETED_ROWS: VectorRow[] = [
  {
    id: "keyword-id",
    path: "memory/keyword.md",
    startLine: 3,
    endLine: 4,
    score: 0.75,
    snippet: "completed",
    source: "memory",
  },
];

async function invokeSearchVector(ranking: RankingFlags) {
  const fallback = vi.spyOn(memoryCpuWorkerRuntime, "runMemoryVectorFallback");
  fallback.mockClear();
  fallback.mockImplementation(async (_target, query) => {
    // Return fresh rows: the completion path appends into its result array.
    return (query.candidateIds ? COMPLETED_ROWS : PRIMARY_ROWS).map((row) =>
      Object.assign({}, row),
    );
  });
  // Keep the test on the generic SQLite branch. Vector readiness is disabled
  // below, so the KNN capability itself is never dereferenced.
  vi.spyOn(memorySearchKnn, "admitMemoryVectorIndex").mockReturnValue(undefined as never);
  const fakeRetrieval = {
    agentId: "main",
    settings: { store: { databasePath: "/tmp/memory-ranking-profile.sqlite" } },
    publishedDatabase: {},
    vector: {
      enabled: false,
      available: false,
      semanticAvailable: false,
      dims: undefined,
      loadError: undefined,
      extensionPath: undefined,
    },
    buildSourceFilter: () => ({ sql: "", params: [] }),
    handleRetrievalError: (_kind: string, error: unknown) => {
      throw error;
    },
    attachRecallMetadata: async (rows: VectorRow[]) => rows,
  };
  const searchVector = (
    MemorySearchRetrieval.prototype as unknown as { searchVector: SearchVectorMethod }
  ).searchVector;
  const result = await searchVector.call(
    fakeRetrieval,
    [1, 0],
    2,
    ["memory"],
    { model: "fixture", aliases: [] },
    {
      meta: null,
      hasIndexedChunks: true,
      hasFtsContent: false,
      vectorState: { state: "complete" },
    },
    ["primary-id", "keyword-id"],
    [],
    undefined,
    ranking,
  );
  return {
    result,
    candidateReads: fallback.mock.calls.map(([, query]) => query.candidateIds),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("vector-score completion gate", () => {
  it("completes scores under current semantics", () => {
    expect(shouldCompleteKeywordVectorScores(CURRENT_RANKING_FLAGS)).toBe(true);
    expect(shouldCompleteKeywordVectorScores(undefined)).toBe(true);
  });

  it("skips completion only when the gate flag is set", () => {
    expect(
      shouldCompleteKeywordVectorScores(
        createRankingFlagsForTest({ gateVectorScoreCompletion: true }),
      ),
    ).toBe(false);
    expect(
      shouldCompleteKeywordVectorScores(createRankingFlagsForTest({ legacyKeywordFallback: true })),
    ).toBe(true);
    expect(
      shouldCompleteKeywordVectorScores(createRankingFlagsForTest({ rawKeywordScaling: true })),
    ).toBe(true);
  });

  it("resolver sets the gate only for lexical-priority", () => {
    expect(shouldCompleteKeywordVectorScores(resolveMemoryRankingFlags("current"))).toBe(true);
    expect(shouldCompleteKeywordVectorScores(resolveMemoryRankingFlags("lexical-priority"))).toBe(
      false,
    );
  });

  it("preserves pre-completion candidates while gating completed rows out of results", async () => {
    const current = await invokeSearchVector(CURRENT_RANKING_FLAGS);
    expect(current.result.candidates).toEqual(PRIMARY_ROWS);
    expect(current.result.results).toEqual([...PRIMARY_ROWS, ...COMPLETED_ROWS]);
    expect(current.candidateReads).toEqual([undefined, ["keyword-id"]]);

    const gated = await invokeSearchVector(
      createRankingFlagsForTest({ gateVectorScoreCompletion: true }),
    );
    expect(gated.result.candidates).toEqual(PRIMARY_ROWS);
    expect(gated.result.results).toEqual(PRIMARY_ROWS);
    expect(gated.result.results).not.toContainEqual(COMPLETED_ROWS[0]);
    expect(gated.candidateReads).toEqual([undefined]);
  });
});
