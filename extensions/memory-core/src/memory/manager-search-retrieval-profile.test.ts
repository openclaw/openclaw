import {
  CURRENT_RANKING_FLAGS,
  createRankingFlagsForTest,
  resolveMemoryRankingFlags,
  shouldCompleteKeywordVectorScores,
} from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { describe, expect, it } from "vitest";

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
});
