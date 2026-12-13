import { describe, expect, it } from "vitest";
import { classifyFailoverReason } from "./classify.js";
import {
  classifyRateLimitWindow,
  hasOrganizationTpmRateLimitEvidence,
  parseClaudeLimitResetDelayMs,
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

describe("Claude Code subscription limit reset", () => {
  const MIN = 60_000;
  // 2026-11-29T17:55:00Z = 23:55 Asia/Dhaka (UTC+6), 12:55 America/New_York (UTC-5).
  const now = Date.parse("2026-11-29T17:55:00.000Z");
  it.each<[string, number | undefined]>([
    ["You've hit your session limit · resets 12:10am (Asia/Dhaka)", 15 * MIN],
    ["You've hit your session limit · resets 11:20pm (Asia/Dhaka)", 23 * 60 * MIN + 25 * MIN],
    ["You've hit your limit · resets 5pm (America/New_York)", 4 * 60 * MIN + 5 * MIN],
    ["You've hit your 5-hour limit · resets 12:55pm (America/New_York)", 24 * 60 * MIN],
    ["You've hit your session limit · resets 12pm (UTC)", 18 * 60 * MIN + 5 * MIN],
    ["You've hit your session limit · resets 12:10am (Not/AZone)", undefined],
    ["You've hit your monthly spend limit", undefined],
    ["rate limit exceeded, resets 5pm (UTC)", undefined],
  ])("parses %s", (message, expected) => {
    if (expected === undefined && message.includes("Not/AZone")) {
      // Unknown zone falls back to the host zone: still a positive delay under 24h.
      const delay = parseClaudeLimitResetDelayMs(message, now);
      expect(delay).toBeGreaterThan(0);
      expect(delay).toBeLessThanOrEqual(24 * 60 * MIN);
      return;
    }
    expect(parseClaudeLimitResetDelayMs(message, now)).toBe(expected);
  });

  it("rolls over across a DST change in the target zone", () => {
    // 2026-03-07T23:00:00Z = 18:00 EST; 3am next morning is after the spring-forward at 2am EST.
    const before = Date.parse("2026-03-08T07:00:00.000Z");
    expect(
      parseClaudeLimitResetDelayMs("You've hit your limit · resets 5am (America/New_York)", before),
    ).toBe(Date.parse("2026-03-08T09:00:00.000Z") - before);
  });

  describe("dated resets", () => {
    const FABLE =
      "You've hit your Fable limit · resets Dec 6 at 4am (Europe/Amsterdam). Switch to another model, or manage usage credits at https://claude.ai/settings/usage?from=cc_cli_limit_message, to continue.";
    // Amsterdam is UTC+1 in December: 4am local = 03:00Z.
    const dec6 = Date.parse("2026-12-06T03:00:00.000Z");
    it("parses the exact Fable notice", () => {
      expect(parseClaudeLimitResetDelayMs(FABLE, now)).toBe(dec6 - now);
    });
    it.each([
      [
        "You've hit your limit · resets Dec 6, 4:30pm (Europe/Amsterdam)",
        "2026-12-06T15:30:00.000Z",
      ],
      ["You've hit your limit · resets December 6 at 4am (UTC)", "2026-12-06T04:00:00.000Z"],
      ["You've hit your limit · resets DEC 6th at 4am (UTC)", "2026-12-06T04:00:00.000Z"],
    ])("parses %s", (message, iso) => {
      expect(parseClaudeLimitResetDelayMs(message, now)).toBe(Date.parse(iso) - now);
    });
    it("uses the zone offset in effect on the target date (DST)", () => {
      const early = Date.parse("2026-03-20T12:00:00.000Z");
      // Mar 29 2026 is the EU spring-forward day; 4am is already CEST (UTC+2) = 02:00Z.
      expect(
        parseClaudeLimitResetDelayMs(
          "You've hit your Fable limit · resets Mar 29 at 4am (Europe/Amsterdam)",
          early,
        ),
      ).toBe(Date.parse("2026-03-29T02:00:00.000Z") - early);
    });
    it("rolls a passed date into next year", () => {
      const dec31 = Date.parse("2026-12-31T12:00:00.000Z");
      expect(
        parseClaudeLimitResetDelayMs("You've hit your limit · resets Jan 2 at 4am (UTC)", dec31),
      ).toBe(Date.parse("2027-01-02T04:00:00.000Z") - dec31);
      // A date earlier this year that already passed is >35 days away next year: dropped.
      expect(
        parseClaudeLimitResetDelayMs("You've hit your limit · resets Mar 2 at 4am (UTC)", now),
      ).toBeUndefined();
    });
    it("drops invalid, too-distant, and time-less dates", () => {
      for (const text of [
        "resets Feb 30 at 4am (UTC)",
        "resets Jan 20 at 4am (UTC)",
        "resets Dec 6",
        "resets December",
      ]) {
        expect(
          parseClaudeLimitResetDelayMs(`You've hit your limit · ${text}`, now),
        ).toBeUndefined();
      }
    });
    it("classifies the Fable notice as a rate limit", () => {
      expect(classifyFailoverReason(FABLE)).toBe("rate_limit");
    });
  });

  it("feeds the provider retry floor", () => {
    const message = "You've hit your session limit · resets 12:10am (Asia/Dhaka)";
    expect(resolveRetryAfterMs(message, now)).toBe(15 * MIN);
    expect(classifyRateLimitWindow(message, now)).toEqual({ kind: "long" });
  });
});
