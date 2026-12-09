import { describe, expect, it } from "vitest";
import { sortAndLimitBy } from "./sort-and-limit.js";

describe("sortAndLimitBy", () => {
  it("orders numeric indices including zero without losing the first or worst entry", () => {
    const entries = [0, -5, 4, -3, 1, 2];
    expect(sortAndLimitBy(entries, 3, (a, b) => a - b)).toEqual([-5, -3, 0]);
    expect(sortAndLimitBy(entries, 3, (a, b) => b - a)).toEqual([4, 2, 1]);
  });
  it.each([1, 200, 201, 1025, 4096, undefined])(
    "matches stable full ordering without mutating input for limit %s",
    (limit) => {
      const entries = Array.from({ length: 2051 }, (_, id) => ({ id, rank: (id * 37) % 23 }));
      const compare = (a: (typeof entries)[number], b: (typeof entries)[number]) => a.rank - b.rank;
      for (const input of [entries, entries.toReversed(), entries.toSorted(compare), []]) {
        const original = [...input];
        const sorted = input.toSorted(compare);
        const expected = limit === undefined ? sorted : sorted.slice(0, limit);
        expect(sortAndLimitBy(input, limit, compare)).toEqual(expected);
        expect(input).toEqual(original);
      }
    },
  );

  it.each([1, -1])("bounds first-page work for rows ordered in direction %s", (direction) => {
    const entries = Array.from({ length: 2_300 }, (_, id) => ({ id, rank: id * direction }));
    let comparisons = 0;
    const selected = sortAndLimitBy(entries, 100, (a, b) => {
      comparisons++;
      return a.rank - b.rank;
    });
    expect(selected).toEqual(entries.toSorted((a, b) => a.rank - b.rank).slice(0, 100));
    expect(comparisons).toBeLessThan(entries.length + 100 * 8);
  });

  it.each([
    { rows: 1_000, modulus: 1_009, limit: 200, maxComparisonsPerRow: 10 },
    { rows: 2_300, modulus: 2_303, limit: 5, maxComparisonsPerRow: 2 },
  ])(
    "bounds comparison work for $rows unordered rows with limit $limit",
    ({ rows, modulus, limit, maxComparisonsPerRow }) => {
      const entries = Array.from({ length: rows }, (_, id) => ({ id, rank: (id * 617) % modulus }));
      let comparisons = 0;
      const selected = sortAndLimitBy(entries, limit, (a, b) => {
        comparisons += 1;
        return a.rank - b.rank;
      });
      expect(selected).toEqual(entries.toSorted((a, b) => a.rank - b.rank).slice(0, limit));
      expect(comparisons).toBeLessThanOrEqual(rows * maxComparisonsPerRow);
    },
  );
});
