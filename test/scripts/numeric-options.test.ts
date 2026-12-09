import { describe, expect, it } from "vitest";
import {
  parseNonNegativeInt,
  parsePositiveInt,
  parsePositiveNumber,
  parseStrictNonNegativeDecimal,
  readPositiveEnvInt,
} from "../../scripts/lib/numeric-options.mjs";

describe("numeric CLI options", () => {
  it("accepts padded CLI counts and rejects them in canonical inputs", () => {
    expect(parsePositiveInt(" 007 ", "--runs")).toBe(7);
    expect(parseNonNegativeInt(" 000 ", "--warmup")).toBe(0);
    expect(() => parsePositiveInt("0", "--runs")).toThrow("--runs must be a positive integer");
    expect(() => parseStrictNonNegativeDecimal("007", "limit")).toThrow(
      "limit must be a non-negative integer",
    );
    expect(() => readPositiveEnvInt("LIMIT", { LIMIT: "007" }, 1)).toThrow("invalid LIMIT: 007");
  });

  it("accepts a leading decimal point for ratios and requires whole warmup counts", () => {
    expect(parsePositiveNumber(".5", "--cpu-core-warn")).toBe(0.5);
    expect(() => parseNonNegativeInt(".5", "--warmup")).toThrow(
      "--warmup must be a non-negative integer",
    );
    expect(() => parsePositiveNumber("0", "--cpu-core-warn")).toThrow(
      "--cpu-core-warn must be a positive number",
    );
  });
});

describe("parseStrictNonNegativeDecimal", () => {
  it("parses canonical decimal values", () => {
    expect(parseStrictNonNegativeDecimal(42, "limit")).toBe(42);
    expect(parseStrictNonNegativeDecimal(" 7 ", "limit")).toBe(7);
  });

  it("rejects non-canonical values", () => {
    expect(() => parseStrictNonNegativeDecimal("1e3", "limit")).toThrow(
      "limit must be a non-negative integer",
    );
  });

  it("distinguishes unsafe canonical integers", () => {
    expect(() => parseStrictNonNegativeDecimal("9007199254740992", "limit")).toThrow(
      "limit must be a safe integer",
    );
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

  it.each(["1e3", "9007199254740992"])("rejects invalid value %s", (raw) => {
    expect(() => readPositiveEnvInt("LIMIT", { LIMIT: raw }, 42)).toThrow(`invalid LIMIT: ${raw}`);
  });
});
