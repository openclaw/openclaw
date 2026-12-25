import type {
  MemoryEntryProvenance,
  MemoryExtraPath,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import type { ExactPathSpecificity } from "./manager-search-types.js";
import { applyMMRToHybridResults, type MMRConfig } from "./mmr.js";
import {
  applyRetrievalRanking,
  hasValidProjectAnnotation,
  prepareActiveProjectKeys,
  projectScoreMultiplier,
} from "./project-ranking.js";
import { applyTemporalDecayToHybridResults, type TemporalDecayConfig } from "./temporal-decay.js";

type HybridSource = string;

export type HybridSearchResult<TSource extends HybridSource = HybridSource> = {
  path: string;
  startLine: number;
  endLine: number;
  score: number;
  vectorScore: number;
  textScore: number;
  snippet: string;
  displaySnippet?: string;
  source: TSource;
  importance?: number;
  triggers?: string;
  projectKey?: string;
  provenance?: MemoryEntryProvenance;
};

type RankedHybridResult<TSource extends HybridSource = HybridSource> =
  HybridSearchResult<TSource> & {
    eligibilityScore: number;
  };

type HybridCandidate<TSource extends HybridSource = HybridSource> = Omit<
  HybridSearchResult<TSource>,
  "score" | "vectorScore" | "textScore"
> & {
  id: string;
  exactPathSpecificity?: ExactPathSpecificity;
};

type HybridVectorResult<TSource extends HybridSource = HybridSource> = HybridCandidate<TSource> & {
  vectorScore: number;
};

type HybridKeywordResult<TSource extends HybridSource = HybridSource> = HybridCandidate<TSource> & {
  textScore: number;
  hasBodyMatch?: boolean;
  rankingScore?: number;
  pathScore?: number;
};

/**
 * Keyword-score scaling selector. Defaults to the current calibrated scale for
 * existing callers; `"identity"` is the #859 raw-BM25 semantics used by the
 * lexical-priority profile.
 */
export type KeywordScoreScale = "current" | "identity";

const identityKeywordScoreScale = (score: number) => score;

export function scoreExactPathTieForTemporalDecay(contentScore: number): number {
  return (1 + Math.max(0, Math.min(1, contentScore))) / 2;
}

function createKeywordScoreScale(keywordScores: number[], bestVectorScore: number) {
  if (bestVectorScore === 0) {
    return (score: number) => score;
  }
  const relevance = (score: number) => score / (1 - score);
  const strongest = Math.max(0, ...keywordScores.filter((score) => score < 1).map(relevance));
  return (score: number) => {
    if (score <= 0) {
      return score;
    }
    const share = score >= 1 ? 1 : relevance(score) / strongest;
    return Math.min(score, share * bestVectorScore);
  };
}

export async function mergeHybridResults<TSource extends HybridSource>(params: {
  vector: HybridVectorResult<TSource>[];
  keyword: HybridKeywordResult<TSource>[];
  vectorWeight: number;
  textWeight: number;
  isNonTextMediaPath?: (path: string) => boolean;
  workspaceDir?: string;
  sessionSourceMtimes?: ReadonlyMap<string, number | undefined>;
  memorySourceMtimes?: ReadonlyMap<string, number | undefined>;
  mmr: MMRConfig;
  temporalDecay: TemporalDecayConfig;
  /** Keyword score scaling selector; defaults to the current calibrated scale. */
  keywordScoreScale?: KeywordScoreScale;
  extraPaths?: MemoryExtraPath[];
  activeProjectKeys?: readonly string[];
  nowMs?: number;
}): Promise<RankedHybridResult<TSource>[]> {
  const { mmr: mmrConfig, temporalDecay: temporalDecayConfig } = params;
  const createCandidate = (r: HybridCandidate<TSource>) => ({
    ...r,
    vectorScore: 0,
    textScore: 0,
    rankingScore: 0,
    pathScore: 0,
    exactPathSpecificity: r.exactPathSpecificity ?? 0,
    hasBodyMatch: false,
    hasVector: false,
    hasKeyword: false,
  });
  const byId = new Map<string, ReturnType<typeof createCandidate>>();

  for (const r of params.vector) {
    byId.set(r.id, {
      ...createCandidate(r),
      vectorScore: r.vectorScore,
      hasVector: true,
    });
  }

  for (const r of params.keyword) {
    const exactPathSpecificity = r.exactPathSpecificity ?? 0;
    const existing = byId.get(r.id) ?? createCandidate(r);
    existing.textScore = r.textScore;
    existing.hasBodyMatch = r.hasBodyMatch ?? r.textScore > 0;
    existing.rankingScore = r.rankingScore ?? r.textScore;
    existing.pathScore = r.pathScore ?? 0;
    existing.exactPathSpecificity = Math.max(
      existing.exactPathSpecificity,
      exactPathSpecificity,
    ) as ExactPathSpecificity;
    existing.hasKeyword = true;
    existing.importance ??= r.importance;
    existing.triggers ??= r.triggers;
    existing.projectKey ??= r.projectKey;
    if (!existing.provenance && r.provenance) {
      existing.provenance = r.provenance;
    }
    if (r.snippet && r.snippet.length > 0) {
      existing.snippet = r.snippet;
      existing.displaySnippet = r.displaySnippet;
    }
    byId.set(r.id, existing);
  }

  const candidates = Array.from(byId.values()).filter(hasValidProjectAnnotation);
  const keywordScoreOf = (entry: (typeof candidates)[number]) =>
    entry.textScore > 0 ? entry.rankingScore : entry.exactPathSpecificity > 0 ? 0 : entry.pathScore;
  const scaleKeywordScore =
    params.keywordScoreScale === "identity"
      ? identityKeywordScoreScale
      : createKeywordScoreScale(
          candidates.map(keywordScoreOf),
          params.vectorWeight > 0
            ? Math.max(0, ...candidates.map((entry) => entry.vectorScore))
            : 0,
        );
  const merged = candidates.map((entry) => {
    const keywordScore = scaleKeywordScore(keywordScoreOf(entry));
    const dropMediaTextSignal =
      entry.hasVector &&
      !entry.hasKeyword &&
      params.vectorWeight > 0 &&
      params.isNonTextMediaPath?.(entry.path) === true;
    const contentScore = dropMediaTextSignal
      ? entry.vectorScore
      : params.vectorWeight * entry.vectorScore + params.textWeight * keywordScore;
    const lexicalRank = entry.hasBodyMatch && entry.textScore === 0 ? entry.rankingScore : 0;
    const rankingScore =
      entry.exactPathSpecificity > 0
        ? temporalDecayConfig.enabled
          ? scoreExactPathTieForTemporalDecay(contentScore)
          : contentScore > 0
            ? contentScore
            : 1
        : contentScore === 0
          ? lexicalRank
          : contentScore;
    return Object.assign(
      {
        path: entry.path,
        startLine: entry.startLine,
        endLine: entry.endLine,
        score: rankingScore,
        vectorScore: entry.vectorScore,
        textScore: entry.textScore,
        exactPathSpecificity: entry.exactPathSpecificity,
        contentScore,
        lexicalRank,
        snippet: entry.snippet,
        source: entry.source,
        importance: entry.importance,
        triggers: entry.triggers,
        projectKey: entry.projectKey,
      },
      entry.provenance ? { provenance: entry.provenance } : {},
      entry.displaySnippet ? { displaySnippet: entry.displaySnippet } : {},
    );
  });

  const activeProjects = prepareActiveProjectKeys(params.activeProjectKeys);
  const weighted = applyRetrievalRanking(merged, activeProjects).map((entry) =>
    Object.assign(entry, {
      eligibilityScore:
        entry.exactPathSpecificity > 0
          ? projectScoreMultiplier(entry.projectKey, activeProjects)
          : entry.contentScore === 0
            ? 0
            : entry.score,
    }),
  );
  const decayed = await applyTemporalDecayToHybridResults({
    results: weighted,
    temporalDecay: temporalDecayConfig,
    workspaceDir: params.workspaceDir,
    extraPaths: params.extraPaths,
    sessionSourceMtimes: params.sessionSourceMtimes,
    memorySourceMtimes: params.memorySourceMtimes,
    nowMs: params.nowMs,
  });
  const rankable = decayed.map((entry) => {
    const rankingScore = entry.score;
    return Object.assign(entry, {
      rankingScore,
      score:
        entry.exactPathSpecificity > 0
          ? projectScoreMultiplier(entry.projectKey, activeProjects)
          : entry.contentScore === 0
            ? 0
            : entry.score,
    });
  });
  const compareRankingScores = (a: (typeof rankable)[number], b: (typeof rankable)[number]) =>
    b.rankingScore - a.rankingScore ||
    b.lexicalRank - a.lexicalRank ||
    a.path.localeCompare(b.path) ||
    a.startLine - b.startLine ||
    a.endLine - b.endLine;
  const nonExact = rankable
    .filter((entry) => entry.exactPathSpecificity === 0)
    // oxlint-disable-next-line unicorn/no-array-sort -- The filtered partition is privately owned.
    .sort((a, b) => b.score - a.score || compareRankingScores(a, b));

  const rerankExactGroup = (entries: typeof rankable) => {
    if (!mmrConfig.enabled) {
      return entries;
    }
    return applyMMRToHybridResults(
      entries.map((entry) => Object.assign(entry, { score: entry.rankingScore })),
      mmrConfig.lambda,
    ).map((entry) =>
      Object.assign(entry, {
        score: projectScoreMultiplier(entry.projectKey, activeProjects),
      }),
    );
  };
  const exact = ([3, 2, 1] as const).flatMap((specificity) => {
    const tier = rankable
      .filter((entry) => entry.exactPathSpecificity === specificity)
      // oxlint-disable-next-line unicorn/no-array-sort -- The filtered tier is privately owned.
      .sort(compareRankingScores);
    if (temporalDecayConfig.enabled) {
      return rerankExactGroup(tier);
    }
    const contentBacked = tier.filter((entry) => entry.contentScore > 0 || entry.lexicalRank > 0);
    const pathOnly = tier.filter((entry) => !(entry.contentScore > 0) && entry.lexicalRank === 0);
    return rerankExactGroup(contentBacked).concat(rerankExactGroup(pathOnly));
  });
  const ranked = [
    ...exact,
    ...(mmrConfig.enabled ? applyMMRToHybridResults(nonExact, mmrConfig.lambda) : nonExact),
  ];

  return ranked.map(
    ({
      exactPathSpecificity: _exactPathSpecificity,
      rankingScore: _rankingScore,
      contentScore: _contentScore,
      lexicalRank: _lexicalRank,
      ...entry
    }) => entry,
  );
}

type HybridResultRange<TSource extends HybridSource = HybridSource> = Pick<
  HybridSearchResult<TSource>,
  "source" | "path" | "startLine" | "endLine"
>;

function hybridResultRangeKey(entry: HybridResultRange): string {
  return `${entry.source}:${entry.path}:${entry.startLine}:${entry.endLine}`;
}

export function selectHybridSearchResults<TSource extends HybridSource>(params: {
  merged: RankedHybridResult<TSource>[];
  keyword: HybridResultRange<TSource>[];
  vectorCandidates: HybridResultRange<TSource>[];
  maxResults: number;
  minScore: number;
}): HybridSearchResult<TSource>[] {
  const strict = params.merged.filter((entry) => entry.eligibilityScore >= params.minScore);
  const selected = strict.slice(0, params.maxResults);
  if (params.keyword.length === 0 || selected.length === params.maxResults) {
    return selected.map(({ eligibilityScore: _eligibilityScore, ...entry }) => entry);
  }

  const keywordKeys = new Set(params.keyword.map((entry) => hybridResultRangeKey(entry)));
  const isLexicalCandidate = (entry: RankedHybridResult<TSource>) =>
    entry.eligibilityScore >= 0 && keywordKeys.has(hybridResultRangeKey(entry));
  if (strict.length === 0) {
    return params.merged
      .filter(isLexicalCandidate)
      .slice(0, params.maxResults)
      .map(({ eligibilityScore: _eligibilityScore, ...entry }) => entry);
  }

  const vectorKeys = new Set(params.vectorCandidates.map(hybridResultRangeKey));
  const seen = new Set(selected.map((entry) => hybridResultRangeKey(entry)));
  for (const entry of params.merged) {
    if (selected.length === params.maxResults) {
      break;
    }
    const key = hybridResultRangeKey(entry);
    if (
      entry.eligibilityScore < params.minScore &&
      (entry.vectorScore === 0 || !vectorKeys.has(key)) &&
      isLexicalCandidate(entry) &&
      !seen.has(key)
    ) {
      seen.add(key);
      selected.push(entry);
    }
  }
  return selected.map(({ eligibilityScore: _eligibilityScore, ...entry }) => entry);
}
