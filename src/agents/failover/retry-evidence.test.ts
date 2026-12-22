import { describe, expect, it } from "vitest";
import {
  classifyRateLimitWindow,
  hasOrganizationTpmRateLimitEvidence,
  resolveRetryAfterMs,
} from "./retry-evidence.js";

const NOW_MS = Date.parse("2015-10-21T07:27:00.000Z");
const MULTIPLE_FLOORS =
  "Retry-After: 0.5 seconds; please try again in 1.25 SECS, then continue.\nRetry after in 1s";
const expectDelay = (message: string, expected: number | undefined, errorBody?: unknown) =>
  expect(resolveRetryAfterMs(message, NOW_MS, errorBody)).toBe(expected);
const tpm = "429 Rate limit reached for gpt in organization org-synthetic on tokens per min (TPM)";
const retryInfo = (retryDelay: string, type = "RetryInfo") => ({
  error: { details: [{ retryDelay, "@type": `type.googleapis.com/google.rpc.${type}` }] },
});

describe("resolveRetryAfterMs", () => {
  it("uses the greatest explicit retry floor before exhausted bucket resets", () => {
    const now = Date.parse("2026-11-29T17:55Z");
    const message = "You've hit your session limit · resets 6pm (UTC)";
    for (const [retry, expected] of [
      [60, 300],
      [600, 600],
    ] as const) {
      expect(
        resolveRetryAfterMs(message, now, {
          headers: {
            "retry-after": String(retry),
            "x-ratelimit-remaining-tokens": "0",
            "x-ratelimit-reset-tokens": "1h",
          },
        }),
      ).toBe(expected * 1000);
    }
  });

  it.each(["2:30am (America/New_York)", "4am (Bad/Zone)", "Feb 30 at 4am (UTC)", "2:67am (UTC)"])(
    "ignores invalid reset %s",
    (reset) => {
      expect(
        resolveRetryAfterMs(
          `You've hit your limit · resets ${reset}`,
          Date.parse("2026-03-08T06:00Z"),
        ),
      ).toBeUndefined();
    },
  );

  it.each([
    ["2026-11-29T17:55Z", "session limit · resets 12:10am (Asia/Dhaka)", "2026-11-29T18:10Z"],
    ["2026-11-29T17:55Z", "limit · resets 12pm (UTC)", "2026-11-30T12:00Z"],
    [
      "2026-11-29T17:55Z",
      "individual usage limit · your session limit resets 3:45pm (America/New_York)",
      "2026-11-29T20:45Z",
    ],
    ["2026-03-09T03:00Z", "session limit · resets 2:30am (America/New_York)", "2026-03-09T06:30Z"],
    ["2026-11-29T17:55Z", "weekly limit · resets Mon 12:00am (Asia/Dhaka)", "2026-11-29T18:00Z"],
    ["2026-11-30T01:00Z", "weekly limit · resets Mon 12:00am (UTC)", "2026-12-07T00:00Z"],
    [
      "2026-11-29T17:55Z",
      "Fable limit · resets Dec 6 at 4am (Europe/Amsterdam)",
      "2026-12-06T03:00Z",
    ],
    ["2026-12-31T23:55Z", "5-hour limit · resets Jan 1, 12am (UTC)", "2027-01-01T00:00Z"],
    ["2026-10-25T00:00Z", "limit · resets 2:30am (Europe/Oslo)", "2026-10-25T00:30Z"],
    ["2026-10-25T00:45Z", "limit · resets 2:30am (Europe/Oslo)", "2026-10-25T01:30Z"],
  ])("uses the next Claude Code reset from %s: %s", (start, notice, end) => {
    const now = Date.parse(start);
    expect(resolveRetryAfterMs(`You've hit your ${notice}`, now)).toBe(Date.parse(end) - now);
  });

  it.each([
    "5-hour limit · resets 4pm",
    "session limit · resets 9:02pm",
    "individual usage limit · your session limit resets 4pm",
  ])("ignores resets outside the five-hour window: %s", (notice) => {
    const now = Date.parse("2026-11-29T16:01Z");
    expect(resolveRetryAfterMs(`You've hit your ${notice} (UTC)`, now)).toBeUndefined();
  });

  it.each<[string, number | undefined, unknown?]>([
    ["Retry-After: 1.25 seconds", 1250],
    ["Retry-After: 0.5 days", 43_200_000],
    ["Retry-After: 0.01ms", 1],
    ["Retry-After: 0s", 0],
    ["Retry-After: iNfInItY milliseconds", Infinity],
    [`Retry-After: ${"9".repeat(400)} days`, Infinity],
    [`Retry-After: ${"0".repeat(101)}2s`, 2000],
    ["Retry-After: 9007199254741 seconds", 9_007_199_254_741_000],
    ["Retry-After: Wed, 21 Oct 2015 07:28:00 GMT", 60_000],
    ["Retry-After: Wed, 21 Oct 2015 07:26:00 GMT", 0],
    ["Retry-After: 1 constructor", undefined],
    [MULTIPLE_FLOORS, 1250],
    [MULTIPLE_FLOORS, 2501, { headers: { "retry-after": "2", "retry-after-ms": "2500.5" } }],
    [MULTIPLE_FLOORS, 1250, JSON.stringify({ headers: { "retry-after": "1" } })],
  ])("resolves the provider floor from %s", (message, expected, errorBody) => {
    expectDelay(message, expected, errorBody);
    if (expected === Infinity) {
      expect(classifyRateLimitWindow(message, NOW_MS)).toEqual({ kind: "long" });
    }
  });

  it("reads Google RetryInfo delays from projected Gemini errors", () => {
    const body = (retryDelay: string) =>
      `429: ${JSON.stringify({
        error: {
          message: "You exceeded your current quota. Please retry in 32.578767138s.",
          details: [
            { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [] },
            ...retryInfo(retryDelay).error.details,
          ],
        },
      })}`;
    expectDelay(body("32s"), 32_579);
    expectDelay(body("40.5s"), 40_500);
    expect(classifyRateLimitWindow(body("3600s"), NOW_MS)).toEqual({ kind: "long" });
    expectDelay(body("soon"), 32_579);
    expectDelay("429 RESOURCE_EXHAUSTED: retry in 4.5s", 4_500);
    expectDelay("429 RESOURCE_EXHAUSTED: please retry soon", undefined);
  });

  it("reads RetryInfo in any key order from a structured error body", () => {
    expectDelay("429 RESOURCE_EXHAUSTED", 12_000, retryInfo("12s"));
    expectDelay("429 RESOURCE_EXHAUSTED", undefined, retryInfo("12s", "Help"));
  });

  it("applies an exhausted-bucket reset only when the provider gave no explicit time", () => {
    const exhausted = {
      status: 429,
      headers: { "x-ratelimit-remaining-tokens": "0", "x-ratelimit-reset-tokens": "5m" },
    };
    expectDelay(`${tpm}. Please try again in 6s.`, 6_000, exhausted);
    expectDelay(tpm, 300_000, exhausted);
    expectDelay(`${tpm}. Please try again in 6s.`, 9_000, {
      ...exhausted,
      headers: { ...exhausted.headers, "retry-after": "9" },
    });
  });
});

describe("classifyRateLimitWindow", () => {
  it("keeps a structured exhausted allowance long despite a short retry instruction", () => {
    expect(
      classifyRateLimitWindow(
        { message: "429 Retry-After: 1 seconds", errorType: "usage_limit_reached" },
        NOW_MS,
      ),
    ).toEqual({ kind: "long" });
  });

  it.each([
    ["请求过于频繁，请稍后重试", "short"],
    ["上下文长度上限为 128k tokens", "unknown"],
  ])("keeps transient throttles and context caps out of long windows: %s", (message, kind) =>
    expect(classifyRateLimitWindow(message, NOW_MS)).toEqual({ kind }),
  );

  it.each([
    [`${tpm}. Please try again in 1s.`, true],
    [`${tpm.replace("tokens per min (TPM)", "requests per min (RPM)")}.`, false],
    [`${tpm.replace("Rate limit reached", "Request too large")}.`, false],
    [
      `${tpm.replace("tokens per min (TPM)", "requests per minute (RPM)")}: Limit 30, Used 30, Requested 100. Please try again in 2s. See the tokens per minute (TPM) guidance for details.`,
      false,
    ],
    ["429 Rate limit reached on tokens per minute (TPM).", false],
  ])("distinguishes exhausted organization TPM from request throttles: %s", (message, expected) =>
    expect(hasOrganizationTpmRateLimitEvidence(message)).toBe(expected),
  );

  it.each([
    ["Try again in 0.5 minutes", { kind: "short", retryAfterSeconds: 30 }],
    ["Retry-After: 60000ms", { kind: "short", retryAfterSeconds: 60 }],
    ["Retry-After: 60001ms", { kind: "long" }],
  ])("compares converted durations against the one-minute limit: %s", (message, expected) =>
    expect(classifyRateLimitWindow(`429 ${message}`, NOW_MS)).toEqual(expected),
  );
});
