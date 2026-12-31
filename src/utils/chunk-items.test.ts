import { describe, expect, it } from "vitest";
import { chunkItems } from "./chunk-items.js";

describe("chunkItems", () => {
  it("returns empty array for empty input", () => {
    expect(chunkItems([], 5)).toEqual([]);
    expect(chunkItems([], 0)).toEqual([[]]);
    expect(chunkItems([], -1)).toEqual([[]]);
  });

  it("wraps each item when size is 1", () => {
    expect(chunkItems([1, 2, 3], 1)).toEqual([[1], [2], [3]]);
  });

  it("handles NaN, infinite, and fractional chunk sizes", () => {
    expect(chunkItems([1, 2, 3], Number.NaN)).toEqual([[1, 2, 3]]);
    expect(chunkItems([], Number.NaN)).toEqual([[]]);
    expect(chunkItems([1, 2, 3], 0.5)).toEqual([[1, 2, 3]]);
    expect(chunkItems([], 0.5)).toEqual([[]]);
    expect(chunkItems([1, 2, 3], 1.5)).toEqual([[1], [2], [3]]);
    expect(chunkItems([1, 2, 3, 4, 5], 2.9)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunkItems([1, 2, 3], Number.POSITIVE_INFINITY)).toEqual([[1, 2, 3]]);
    expect(chunkItems([], Number.POSITIVE_INFINITY)).toEqual([]);
    expect(chunkItems([1, 2, 3], Number.NEGATIVE_INFINITY)).toEqual([[1, 2, 3]]);
    expect(chunkItems([], Number.NEGATIVE_INFINITY)).toEqual([[]]);
    expect(chunkItems([1, 2, 3], 0)).toEqual([[1, 2, 3]]);
    expect(chunkItems([1, 2, 3], -1)).toEqual([[1, 2, 3]]);
    expect(chunkItems([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
});
