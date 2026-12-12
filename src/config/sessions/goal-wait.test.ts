import { describe, expect, it } from "vitest";
import {
  GOAL_WAIT_DEFAULT_MAX_TOTAL_MS,
  GOAL_WAIT_DEFAULT_MAX_WAIT_MS,
  GOAL_WAIT_DEFAULT_MAX_COUNT,
  GOAL_WAIT_HARD_CAP_MS,
  isGoalWaitEnabled,
  parseGoalWaitDuration,
  resolveGoalWaitRequest,
  resolveGoalWaitSettings,
  resolveGoalWaitTexts,
} from "./goal-wait-config.js";

describe("goal wait settings", () => {
  it("is off and inert by default", () => {
    const settings = resolveGoalWaitSettings({});
    expect(settings).toEqual({
      enabled: false,
      defaultMaxWaitMs: GOAL_WAIT_DEFAULT_MAX_WAIT_MS,
      maxWaitCount: GOAL_WAIT_DEFAULT_MAX_COUNT,
      maxTotalWaitMs: GOAL_WAIT_DEFAULT_MAX_TOTAL_MS,
    });
    expect(isGoalWaitEnabled({})).toBe(false);
  });

  it("requires a literal true and honors its tuning", () => {
    expect(isGoalWaitEnabled({ agents: { defaults: { experimental: { goalWait: false } } } })).toBe(
      false,
    );
    expect(isGoalWaitEnabled({ agents: { defaults: { experimental: { goalWait: true } } } })).toBe(
      true,
    );
    const settings = resolveGoalWaitSettings({
      agents: {
        defaults: {
          experimental: {
            goalWait: true,
            goalWaitDefaultMs: 60_000,
            goalWaitMaxCount: 1,
            goalWaitMaxTotalMs: 120_000,
          },
        },
      },
    });
    expect(settings).toEqual({
      enabled: true,
      defaultMaxWaitMs: 60_000,
      maxWaitCount: 1,
      maxTotalWaitMs: 120_000,
    });
  });

  it("ignores invalid tuning instead of widening the budget", () => {
    const settings = resolveGoalWaitSettings({
      agents: {
        defaults: {
          experimental: { goalWait: true, goalWaitMaxCount: 0, goalWaitMaxTotalMs: -5 },
        },
      },
    });
    expect(settings.maxWaitCount).toBe(GOAL_WAIT_DEFAULT_MAX_COUNT);
    expect(settings.maxTotalWaitMs).toBe(GOAL_WAIT_DEFAULT_MAX_TOTAL_MS);
  });
});

describe("goal wait request", () => {
  const now = Date.parse("2026-12-12T12:00:00Z");
  const resolve = (params: { until?: unknown; seconds?: unknown; maxWaitMs?: number }) =>
    resolveGoalWaitRequest({
      until: params.until,
      seconds: params.seconds,
      now,
      maxWaitMs: params.maxWaitMs ?? GOAL_WAIT_DEFAULT_MAX_WAIT_MS,
    });

  it("accepts exactly one deadline", () => {
    expect(resolve({ seconds: 600 })).toEqual({
      ok: true,
      kind: "duration",
      untilMs: now + 600_000,
    });
    expect(resolve({ until: "2026-12-12T13:00:00Z" })).toEqual({
      ok: true,
      kind: "until",
      untilMs: now + 3_600_000,
    });
    // 13:00 at +01:00 is 12:00Z - the same instant as now, so use a later offset time.
    expect(resolve({ until: "2026-12-12T14:00:00+01:00" })).toEqual({
      ok: true,
      kind: "until",
      untilMs: Date.parse("2026-12-12T14:00:00+01:00"),
    });
  });

  it("refuses both or neither deadline", () => {
    expect(resolve({})).toEqual({ ok: false, error: "pass exactly one of until or seconds" });
    expect(resolve({ until: "2026-12-12T13:00:00Z", seconds: 60 })).toEqual({
      ok: false,
      error: "pass exactly one of until or seconds",
    });
  });

  it("refuses a non-positive, fractional or oversized seconds value", () => {
    expect(resolve({ seconds: 0 }).ok).toBe(false);
    expect(resolve({ seconds: -1 }).ok).toBe(false);
    expect(resolve({ seconds: 1.5 }).ok).toBe(false);
    expect(resolve({ seconds: 86_401 }).ok).toBe(false);
    expect(resolve({ seconds: 86_400 }).ok).toBe(true);
  });

  it("requires an offset on until and a future instant", () => {
    expect(resolve({ until: "2026-12-12T13:00:00" }).ok).toBe(false);
    expect(resolve({ until: "not a date" }).ok).toBe(false);
    expect(resolve({ until: "2026-12-12T11:00:00Z" }).ok).toBe(false);
  });

  it("clamps the deadline to the ceiling and the hard cap", () => {
    expect(resolve({ seconds: 7200, maxWaitMs: 600_000 })).toEqual({
      ok: true,
      kind: "duration",
      untilMs: now + 600_000,
    });
    expect(resolve({ until: "2026-12-20T13:00:00Z", maxWaitMs: GOAL_WAIT_HARD_CAP_MS })).toEqual({
      ok: true,
      kind: "until",
      untilMs: now + GOAL_WAIT_HARD_CAP_MS,
    });
  });
});

describe("goal wait texts", () => {
  it("requires a bounded, single-line reason", () => {
    expect(resolveGoalWaitTexts({ reason: "  waiting for CI  ", expect: undefined })).toEqual({
      ok: true,
      reason: "waiting for CI",
    });
    expect(resolveGoalWaitTexts({ reason: undefined, expect: undefined })).toEqual({
      ok: false,
      error: "reason is required",
    });
    expect(resolveGoalWaitTexts({ reason: "  ", expect: undefined })).toEqual({
      ok: false,
      error: "reason must not be empty",
    });
    expect(resolveGoalWaitTexts({ reason: "two\nlines", expect: undefined })).toEqual({
      ok: false,
      error: "reason must be a single line",
    });
    expect(resolveGoalWaitTexts({ reason: "x".repeat(201), expect: undefined }).ok).toBe(false);
    expect(resolveGoalWaitTexts({ reason: "ok", expect: "y".repeat(201) }).ok).toBe(false);
    expect(resolveGoalWaitTexts({ reason: "ok", expect: "deploy green" })).toEqual({
      ok: true,
      reason: "ok",
      expect: "deploy green",
    });
  });
});

describe("goal wait durations", () => {
  it("parses the documented units and refuses the rest", () => {
    expect(parseGoalWaitDuration("30s")).toBe(30_000);
    expect(parseGoalWaitDuration("30m")).toBe(1_800_000);
    expect(parseGoalWaitDuration("4h")).toBe(14_400_000);
    expect(parseGoalWaitDuration("1d")).toBe(GOAL_WAIT_HARD_CAP_MS);
    expect(parseGoalWaitDuration("2d")).toBe(GOAL_WAIT_HARD_CAP_MS);
    expect(parseGoalWaitDuration("0h")).toBeUndefined();
    expect(parseGoalWaitDuration("4 hours")).toBeUndefined();
    expect(parseGoalWaitDuration(4)).toBeUndefined();
    expect(parseGoalWaitDuration(undefined)).toBeUndefined();
  });
});
