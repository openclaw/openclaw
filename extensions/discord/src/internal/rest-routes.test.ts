// Discord tests cover rest routes plugin behavior.
import { MAX_DATE_TIMESTAMP_MS } from "openclaw/plugin-sdk/number-runtime";
import { describe, expect, it, vi } from "vitest";
import { readHeaderNumber, readResetAt } from "./rest-routes.js";

describe("Discord REST rate limit header parsing", () => {
  it("rejects non-decimal numeric header forms", () => {
    const headers = new Headers({
      "X-RateLimit-Limit": "0x10",
      "X-RateLimit-Remaining": "1e3",
      "X-RateLimit-Reset-After": `1${"0".repeat(309)}`,
    });

    expect(readHeaderNumber(headers, "X-RateLimit-Limit")).toBeUndefined();
    expect(readHeaderNumber(headers, "X-RateLimit-Remaining")).toBeUndefined();
    expect(readHeaderNumber(headers, "X-RateLimit-Reset-After")).toBeUndefined();
  });

  it("rejects unsafe finite numeric header magnitudes", () => {
    const headers = new Headers({
      "X-RateLimit-Reset-After": "9007199254740993",
    });

    expect(readHeaderNumber(headers, "X-RateLimit-Reset-After")).toBeUndefined();
  });

  const now = Date.parse("2026-05-28T12:00:00.000Z");
  it.each([
    { at: now, seconds: "0.0004", expected: now + 1 },
    { at: MAX_DATE_TIMESTAMP_MS, seconds: "1", expected: undefined },
  ])("rounds reset-after $seconds up within the Date range at $at", ({ at, seconds, expected }) => {
    vi.useFakeTimers({ now: at });
    try {
      const response = new Response(null, { headers: { "X-RateLimit-Reset-After": seconds } });
      expect(readResetAt(response)).toBe(expected);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops absolute reset headers outside the Date range", () => {
    const response = new Response(null, {
      headers: { "X-RateLimit-Reset": String(MAX_DATE_TIMESTAMP_MS / 1000 + 1) },
    });

    expect(readResetAt(response)).toBeUndefined();
  });
});
