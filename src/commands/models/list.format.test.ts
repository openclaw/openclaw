import { describe, expect, it } from "vitest";
import { visibleWidth } from "../../../packages/terminal-core/src/ansi.js";
import { formatTokenK, truncate } from "./list.format.js";

describe("formatTokenK", () => {
  it("formats small, k, and million-token counts", () => {
    expect(formatTokenK(999)).toBe("999");
    expect(formatTokenK(1_000)).toBe("1k");
    expect(formatTokenK(200_000)).toBe("200k");
    expect(formatTokenK(999_499)).toBe("999k");
    expect(formatTokenK(999_500)).toBe("1.0m");
    expect(formatTokenK(999_999)).toBe("1.0m");
    expect(formatTokenK(1_000_000)).toBe("1.0m");
    expect(formatTokenK(1_048_576)).toBe("1.0m");
    expect(formatTokenK(1_500_000)).toBe("1.5m");
    expect(formatTokenK(2_000_000)).toBe("2.0m");
  });

  it("returns a dash for missing or non-finite values", () => {
    expect(formatTokenK(undefined)).toBe("-");
    expect(formatTokenK(null)).toBe("-");
    expect(formatTokenK(0)).toBe("-");
    expect(formatTokenK(Number.NaN)).toBe("-");
  });
});

describe("truncate", () => {
  it("keeps ellipsis-suffixed truncation on a terminal-width boundary", () => {
    const grin = String.fromCodePoint(0x1f600);
    const result = truncate(`ab${grin}cde`, 6);

    expect(result).toBe("ab...");
    expect(visibleWidth(result)).toBe(5);
  });

  it("drops an over-wide grapheme when the budget is too small", () => {
    const grin = String.fromCodePoint(0x1f600);
    const result = truncate(grin, 1);

    expect(result).toBe("");
  });

  it("sanitizes terminal controls before measuring visible width", () => {
    expect(truncate("ab\u001B]2;hidden\u0007cd", 6)).toBe("abcd");
  });
});
