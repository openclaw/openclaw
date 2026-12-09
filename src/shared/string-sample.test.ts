import { describe, expect, it } from "vitest";
import { summarizeStringEntries } from "./string-sample.js";

describe("summarizeStringEntries", () => {
  it("returns emptyText for empty lists", () => {
    expect(summarizeStringEntries({ entries: [], emptyText: "any" })).toBe("any");
    expect(summarizeStringEntries({ entries: null })).toBe("");
  });

  it("uses the default limit when none is provided", () => {
    expect(summarizeStringEntries({ entries: ["a", "b", "c", "d", "e", "f", "g"] })).toBe(
      "a, b, c, d, e, f (+1)",
    );
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "uses the default limit for %s",
    (limit) => {
      expect(summarizeStringEntries({ entries: ["a", "b", "c", "d", "e", "f", "g"], limit })).toBe(
        "a, b, c, d, e, f (+1)",
      );
    },
  );

  it.each([
    [-1, "third (+2)"],
    [0, "third (+2)"],
    [0.5, "third (+2)"],
    [2.75, "third, first (+1)"],
  ] as const)("samples in input order with a finite limit of %s", (limit, expected) => {
    expect(summarizeStringEntries({ entries: ["third", "first", "second"], limit })).toBe(expected);
  });

  it("does not add a suffix when the limit exactly matches the entry count", () => {
    expect(
      summarizeStringEntries({ entries: ["a", "b", "c"], limit: 3, emptyText: "ignored" }),
    ).toBe("a, b, c");
  });
});
