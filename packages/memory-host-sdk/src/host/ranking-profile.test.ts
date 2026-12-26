import { describe, expect, it } from "vitest";
import {
  CURRENT_RANKING_FLAGS,
  DEFAULT_MEMORY_RANKING_PROFILE,
  appliesRankingProfile,
  createRankingFlagsForTest,
  resolveEffectiveMemoryRankingProfile,
  resolveMemoryRankingFlags,
} from "./ranking-profile.js";

describe("ranking profile resolver", () => {
  it("defaults to current semantics", () => {
    expect(DEFAULT_MEMORY_RANKING_PROFILE).toBe("current");
    expect(resolveMemoryRankingFlags(undefined)).toBe(CURRENT_RANKING_FLAGS);
    expect(resolveMemoryRankingFlags("current")).toBe(CURRENT_RANKING_FLAGS);
    expect(resolveMemoryRankingFlags("current")).toEqual({
      legacyKeywordFallback: false,
      gateVectorScoreCompletion: false,
      rawKeywordScaling: false,
    });
  });

  it("maps lexical-priority to all three mechanisms", () => {
    expect(resolveMemoryRankingFlags("lexical-priority")).toEqual({
      legacyKeywordFallback: true,
      gateVectorScoreCompletion: true,
      rawKeywordScaling: true,
    });
  });

  it("constructs an internal flags carrier with individual flags for mechanism tests", () => {
    expect(createRankingFlagsForTest({ rawKeywordScaling: true })).toEqual({
      legacyKeywordFallback: false,
      gateVectorScoreCompletion: false,
      rawKeywordScaling: true,
    });
    expect(createRankingFlagsForTest({ legacyKeywordFallback: true })).toEqual({
      legacyKeywordFallback: true,
      gateVectorScoreCompletion: false,
      rawKeywordScaling: false,
    });
    expect(createRankingFlagsForTest({ gateVectorScoreCompletion: true })).toEqual({
      legacyKeywordFallback: false,
      gateVectorScoreCompletion: true,
      rawKeywordScaling: false,
    });
  });

  it("applies the profile to hybrid retrieval only", () => {
    expect(
      appliesRankingProfile({ hybridEnabled: true, lexicalOnly: false, ftsOnlyProvider: false }),
    ).toBe(true);
    // Explicit lexical-only callers (Active Memory trigger recall) and fts-only
    // providers keep the keyword contract they were tuned against.
    expect(
      appliesRankingProfile({ hybridEnabled: true, lexicalOnly: true, ftsOnlyProvider: false }),
    ).toBe(false);
    expect(
      appliesRankingProfile({ hybridEnabled: true, lexicalOnly: false, ftsOnlyProvider: true }),
    ).toBe(false);
    expect(
      appliesRankingProfile({ hybridEnabled: false, lexicalOnly: false, ftsOnlyProvider: false }),
    ).toBe(false);
  });

  it("keeps one backend decision for search and status", () => {
    expect(
      resolveEffectiveMemoryRankingProfile({ profile: "lexical-priority", postgresBackend: true }),
    ).toBe("current");
    expect(
      resolveEffectiveMemoryRankingProfile({
        profile: "lexical-priority",
        postgresBackend: false,
      }),
    ).toBe("lexical-priority");
    expect(
      resolveEffectiveMemoryRankingProfile({ profile: undefined, postgresBackend: false }),
    ).toBe("current");
  });
});
