import { describe, expect, it, vi } from "vitest";
import { pruneMapToMaxSize, touchBoundedSet } from "./map-size.js";

it("refreshes repeated set keys and prunes all excess oldest entries", () => {
  const keys = new Set(["a", "b", "c", "d"]);
  touchBoundedSet(keys, "b", 2);
  expect([...keys]).toEqual(["d", "b"]);
  touchBoundedSet(keys, "e", 2);
  expect([...keys]).toEqual(["b", "e"]);
});

describe("pruneMapToMaxSize", () => {
  const entries = [
    ["a", 1],
    ["b", 2],
    ["c", 3],
  ] as const;

  it("prunes excess entries without restarting iteration for each deletion", () => {
    const rows = Array.from({ length: 64 }, (_, key) => [key, `value-${key}`] as const);
    const map = new Map(rows.toReversed());
    const traversals = [
      vi.spyOn(map, "keys"),
      vi.spyOn(map, "entries"),
      vi.spyOn(map, "values"),
      vi.spyOn(map, Symbol.iterator),
      vi.spyOn(map, "forEach"),
    ];
    try {
      pruneMapToMaxSize(map, 2);
      const starts = traversals.reduce((count, spy) => count + spy.mock.calls.length, 0);
      expect(starts).toBeLessThanOrEqual(1);
      expect([...map.keys()]).toEqual([1, 0]);
    } finally {
      for (const spy of traversals) {
        spy.mockRestore();
      }
    }
  });

  it.each([
    {
      name: "floors fractional limits and keeps newest entries",
      maxSize: 2.9,
      expected: [
        ["b", 2],
        ["c", 3],
      ],
    },
    { name: "clears maps for zero limits", maxSize: 0, expected: [] },
    { name: "leaves maps untouched for NaN limits", maxSize: Number.NaN, expected: entries },
    {
      name: "leaves maps untouched for positive infinity limits",
      maxSize: Number.POSITIVE_INFINITY,
      expected: entries,
    },
    {
      name: "clears maps for negative infinity limits",
      maxSize: Number.NEGATIVE_INFINITY,
      expected: [],
    },
    { name: "leaves undersized maps untouched", maxSize: 5, expected: entries },
  ])("$name", ({ maxSize, expected }) => {
    const map = new Map(entries);
    pruneMapToMaxSize(map, maxSize);
    expect([...map.entries()]).toEqual(expected);
  });
});
