import { describe, expect, it } from "vitest";
import {
  parseStrictNonNegativeDecimal,
  readPositiveEnvInt,
} from "../../scripts/lib/numeric-options.mjs";

describe("parseStrictNonNegativeDecimal", () => {
  it("parses canonical decimal values", () => {
    expect(parseStrictNonNegativeDecimal(42, "limit")).toBe(42);
  });
});

describe("readPositiveEnvInt", () => {
  it("uses the fallback for missing or blank values", () => {
    expect(readPositiveEnvInt("LIMIT", {}, 42)).toBe(42);
    expect(readPositiveEnvInt("LIMIT", { LIMIT: "  " }, 42)).toBe(42);
  });

  it("reads strict positive safe integers", () => {
    expect(readPositiveEnvInt("LIMIT", { LIMIT: " 123 " }, 42)).toBe(123);
  });
});
