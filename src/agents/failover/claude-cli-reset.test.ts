import { describe, expect, it } from "vitest";
import { claudeCliResetSeconds } from "./claude-cli-reset.js";
import { classifyRateLimitWindow, resolveRetryAfterMs } from "./retry-evidence.js";

// 2026-11-28 19:22:24 Europe/Warsaw (CET, UTC+1): the turn that hit the weekly limit.
const NOW_MS = Date.parse("2026-11-28T18:22:24.000Z");
const WEEKLY = "You've hit your weekly limit · resets Dec 4 at 2am (Europe/Warsaw)";
const at = (iso: string) => (Date.parse(iso) - NOW_MS) / 1000;

describe("claudeCliResetSeconds", () => {
  it.each<[string, number | undefined]>([
    [WEEKLY, at("2026-12-04T01:00:00Z")],
    ["Claude AI usage limit reached · resets 8:30pm (Europe/Warsaw)", at("2026-11-28T19:30:00Z")],
    // A bare time already past today means tomorrow.
    ["5-hour limit reached ∙ resets 3am (Europe/Warsaw)", at("2026-11-29T02:00:00Z")],
    ["You've hit your limit · resets 12pm (UTC)", at("2026-11-29T12:00:00Z")],
    ["resets 12am (UTC)", at("2026-11-29T00:00:00Z")],
    ["resets Dec 4, 2026 at 2am (America/New_York)", at("2026-12-04T07:00:00Z")],
    ["resets December 4 at 2:15PM (Asia/Kolkata)", at("2026-12-04T08:45:00Z")],
    // Suffixes added by the fallback chain do not hide the reset.
    [`${WEEKLY} (rate_limit) | sonnet: ${WEEKLY}`, at("2026-12-04T01:00:00Z")],
    ["resets 2am (Not/AZone)", undefined],
    ["resets 13pm (UTC)", undefined],
    ["resets 2:75am (UTC)", undefined],
    ["resets soon", undefined],
    ["", undefined],
  ])("%s", (message, expected) => {
    const seconds = claudeCliResetSeconds(message, NOW_MS);
    if (expected === undefined) {
      expect(seconds).toBeUndefined();
    } else {
      expect(seconds).toBeCloseTo(expected, 3);
    }
  });

  it("rolls a date already past into next year", () => {
    const lateDecember = Date.parse("2026-12-30T10:00:00Z");
    expect(claudeCliResetSeconds("resets Jan 2 at 9am (UTC)", lateDecember)).toBe(
      (Date.parse("2027-01-02T09:00:00Z") - lateDecember) / 1000,
    );
  });

  it("follows the zone offset across a DST change", () => {
    const beforeSpringForward = Date.parse("2027-03-27T12:00:00Z");
    expect(claudeCliResetSeconds("resets Mar 29 at 2am (Europe/Warsaw)", beforeSpringForward)).toBe(
      (Date.parse("2027-03-29T00:00:00Z") - beforeSpringForward) / 1000,
    );
  });

  it("rejects resets further away than any subscription window", () => {
    expect(claudeCliResetSeconds("resets Feb 20 at 2am (UTC)", NOW_MS)).toBeUndefined();
  });
});

describe("Claude CLI weekly limit through retry evidence", () => {
  it("gives the profile a retry-after until the reset", () => {
    expect(resolveRetryAfterMs(WEEKLY, NOW_MS)).toBe(Date.parse("2026-12-04T01:00:00Z") - NOW_MS);
  });

  it("keeps the weekly limit a long window", () => {
    expect(classifyRateLimitWindow(WEEKLY, NOW_MS)).toEqual({ kind: "long" });
  });

  it("leaves existing retry prose unchanged", () => {
    expect(resolveRetryAfterMs("429 Too Many Requests, retry in 30 seconds", NOW_MS)).toBe(30_000);
  });
});
