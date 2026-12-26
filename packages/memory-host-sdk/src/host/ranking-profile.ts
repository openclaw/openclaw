/**
 * Internal ranking-profile flags shared by the config resolver and the
 * memory-core retrieval worker. Public config exposes only the single
 * `query.rankingProfile` enum; these derived flags are resolver outputs and
 * are intentionally NOT part of `ResolvedMemorySearchConfig` or any config
 * schema. The enum -> flags resolver is the supported test seam.
 */
export const MEMORY_RANKING_PROFILES = ["current", "lexical-priority"] as const;
export type MemoryRankingProfile = (typeof MEMORY_RANKING_PROFILES)[number];

export const DEFAULT_MEMORY_RANKING_PROFILE: MemoryRankingProfile = "current";

/**
 * Internal mechanism selector. All flags default to `"current"` semantics so
 * direct callers that never construct a profile keep today's behavior.
 */
export type RankingFlags = {
  /**
   * Per-term thin-pool lexical fallback with original-query
   * ranking/exact-path routing. EXCLUDES fallback boost (168651 stays on in
   * both profiles).
   */
  legacyKeywordFallback: boolean;
  /**
   * Complete stored vector scores for keyword candidates outside the primary
   * vector window. Gated OFF under `lexical-priority`; the pre-completion
   * candidate set is preserved either way.
   */
  gateVectorScoreCompletion: boolean;
  /**
   * Identity/raw BM25 keyword scaling instead of
   * `createKeywordScoreScale` calibration.
   */
  rawKeywordScaling: boolean;
};

export const CURRENT_RANKING_FLAGS: Readonly<RankingFlags> = Object.freeze({
  legacyKeywordFallback: false,
  gateVectorScoreCompletion: false,
  rawKeywordScaling: false,
});

const LEXICAL_PRIORITY_RANKING_FLAGS: Readonly<RankingFlags> = Object.freeze({
  legacyKeywordFallback: true,
  gateVectorScoreCompletion: true,
  rawKeywordScaling: true,
});

/**
 * Pure enum -> internal flags resolver. Exported for direct unit tests; the
 * worker/manager code path consumes only this shape.
 */
export function resolveMemoryRankingFlags(
  profile: MemoryRankingProfile | undefined,
): Readonly<RankingFlags> {
  return profile === "lexical-priority" ? LEXICAL_PRIORITY_RANKING_FLAGS : CURRENT_RANKING_FLAGS;
}

/**
 * Retrieval shapes the profile is documented to affect: hybrid retrieval only.
 * Keyword-only lookups (`lexicalOnly` callers such as Active Memory trigger
 * recall) and fts-only providers keep the keyword contract they were tuned
 * against, so one decision covers search and any future caller.
 */
export function appliesRankingProfile(params: {
  hybridEnabled: boolean;
  lexicalOnly: boolean;
  ftsOnlyProvider: boolean;
}): boolean {
  return params.hybridEnabled && !params.lexicalOnly && !params.ftsOnlyProvider;
}

/**
 * Single source of truth for the backend split: PostgreSQL implements only the
 * current keyword semantics, so a configured profile is inert there. Search and
 * `memory status` both ask this function instead of each re-deciding it.
 */
export function resolveEffectiveMemoryRankingProfile(params: {
  profile: MemoryRankingProfile | undefined;
  postgresBackend: boolean;
}): MemoryRankingProfile {
  if (params.postgresBackend) {
    return DEFAULT_MEMORY_RANKING_PROFILE;
  }
  return params.profile ?? DEFAULT_MEMORY_RANKING_PROFILE;
}

/**
 * Whether stored vector scores for keyword candidates outside the primary
 * vector window should be completed into the fusion result set. The
 * pre-completion candidate set is preserved by the caller either way.
 */
export function shouldCompleteKeywordVectorScores(
  flags: Pick<RankingFlags, "gateVectorScoreCompletion"> | undefined,
): boolean {
  return flags?.gateVectorScoreCompletion !== true;
}

/** Test-only constructor for a flags carrier with individual flags set. */
export function createRankingFlagsForTest(overrides: Partial<RankingFlags> = {}): RankingFlags {
  return { ...CURRENT_RANKING_FLAGS, ...overrides };
}
