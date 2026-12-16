import { describe, expect, it } from "vitest";
import { renderTelegramMonospaceGrid } from "./text-width.js";

describe("renderTelegramMonospaceGrid", () => {
  it("measures a long non-printing grapheme ending in a printable Extend character quickly", () => {
    const cell = `${"\u200C".repeat(26)}\uFF9E`;
    const started = performance.now();
    const grid = renderTelegramMonospaceGrid([
      ["k", "v"],
      ["a", cell],
    ]);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(grid).toBe(`| k   | v   |\n| a   | ${cell}   |`);
  });
});
