import { describe, expect, it } from "vitest";
import { mergeHybridResults } from "./hybrid.js";

const baseParams = {
  vectorWeight: 0.7,
  textWeight: 0.3,
  mmr: { enabled: false, lambda: 0.7 },
  temporalDecay: { enabled: false, halfLifeDays: 30 },
} as const;

function mergeWithScale(keywordScoreScale?: "current" | "identity") {
  return mergeHybridResults({
    ...baseParams,
    vector: [
      {
        id: "vector-1",
        path: "memory/vector.md",
        startLine: 1,
        endLine: 2,
        source: "memory",
        snippet: "vector",
        vectorScore: 0.9,
      },
    ],
    keyword: [
      {
        id: "keyword-1",
        path: "memory/keyword.md",
        startLine: 1,
        endLine: 2,
        source: "memory",
        snippet: "keyword",
        textScore: 0.5,
        rankingScore: 0.5,
      },
      {
        id: "keyword-2",
        path: "memory/keyword-weak.md",
        startLine: 1,
        endLine: 2,
        source: "memory",
        snippet: "weak",
        textScore: 0.25,
        rankingScore: 0.25,
      },
    ],
    ...(keywordScoreScale ? { keywordScoreScale } : {}),
  });
}

describe("hybrid keyword score scaling selector", () => {
  it("defaults to the current calibrated scale", async () => {
    const implicit = await mergeWithScale();
    const current = await mergeWithScale("current");
    expect(implicit.map((entry) => entry.score)).toEqual(current.map((entry) => entry.score));
  });

  it("uses raw/identity keyword scores under the profile selector", async () => {
    const identity = await mergeWithScale("identity");
    const keyword = identity.find((entry) => entry.path === "memory/keyword.md");
    expect(keyword).toBeDefined();
    // No best-vector calibration: 0.3 * 0.5 = 0.15 content contribution.
    expect(keyword?.score).toBeCloseTo(0.15, 10);
    const weak = identity.find((entry) => entry.path === "memory/keyword-weak.md");
    expect(weak?.score).toBeCloseTo(0.075, 10);
  });

  it("calibrates keyword scores against the best vector score under current", async () => {
    const current = await mergeHybridResults({
      ...baseParams,
      vector: [
        {
          id: "vector-1",
          path: "memory/vector.md",
          startLine: 1,
          endLine: 2,
          source: "memory",
          snippet: "vector",
          vectorScore: 0.1,
        },
      ],
      keyword: [
        {
          id: "keyword-1",
          path: "memory/keyword.md",
          startLine: 1,
          endLine: 2,
          source: "memory",
          snippet: "keyword",
          textScore: 0.5,
          rankingScore: 0.5,
        },
      ],
      keywordScoreScale: "current",
    });
    const keyword = current.find((entry) => entry.path === "memory/keyword.md");
    // Strongest keyword is capped at the best vector score (0.1), not 0.5.
    expect(keyword?.score).toBeCloseTo(0.03, 10);
  });
});
