import { describe, expect, it } from "vitest";
import {
  CURRENT_RANKING_FLAGS,
  DEFAULT_MEMORY_RANKING_PROFILE,
  createRankingFlagsForTest,
  normalizeMemoryRankingProfile,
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

  it("normalizes unknown values to current (runtime never sees invalid config)", () => {
    expect(normalizeMemoryRankingProfile("bogus")).toBe("current");
    expect(normalizeMemoryRankingProfile(undefined)).toBe("current");
    expect(normalizeMemoryRankingProfile("lexical-priority")).toBe("lexical-priority");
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
});
