import { describe, expect, it } from "vitest";
import { ExpectedCliError } from "./expected-cli-error.js";
import { parseTimeoutMs, parseTimeoutMsWithFallback } from "./parse-timeout.js";

describe("parseTimeoutMs", () => {
  it.each([undefined, "", "nope", "10abc", "1.5", "0x10", "0"])("rejects %j", (raw) => {
    expect(parseTimeoutMs(raw)).toBeUndefined();
  });
});

describe("parseTimeoutMsWithFallback", () => {
  it.each([undefined, null, "  "])("uses the fallback for missing value %j", (raw) => {
    expect(parseTimeoutMsWithFallback(raw, 3000)).toBe(3000);
  });

  it.each([2500, 2500n, "2500", "+2500"])("parses positive value %s", (raw) => {
    expect(parseTimeoutMsWithFallback(raw, 3000)).toBe(2500);
  });

  it.each([
    { flag: "--timeout", raw: {}, options: {} },
    { flag: "--timeout-ms", raw: "  ", options: { flagName: "--timeout-ms" } },
  ])("reports $flag in human and machine output for invalid input", ({ flag, raw, options }) => {
    const parse = () => parseTimeoutMsWithFallback(raw, 3000, { invalidType: "error", ...options });
    const message = `Invalid ${flag}. Use a positive millisecond value, e.g. ${flag} 30000.`;
    expect(parse).toThrow(ExpectedCliError);
    expect(parse).toThrow(
      expect.objectContaining({ message, humanOutput: message, machineOutput: message }),
    );
  });

  it("throws on non-positive parsed values", () => {
    expect(() => parseTimeoutMsWithFallback("0", 3000, { flagName: "--timeout-ms" })).toThrow(
      'Invalid --timeout-ms. Use a positive millisecond value, e.g. --timeout-ms 30000. Received: "0".',
    );
    expect(() => parseTimeoutMsWithFallback("-1", 3000)).toThrow('Received: "-1"');
  });
});
