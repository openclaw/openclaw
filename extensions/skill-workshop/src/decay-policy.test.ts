import { describe, expect, it } from "vitest";
import {
  countObservedTurnsAfter,
  DAY_MS,
  evaluateArchivedSkillPruneDecision,
  evaluateSkillArchiveDecision,
  LABS_ARCHIVE_PRUNE_DAYS,
  LABS_DECAY_ACTIVE_TURNS_THRESHOLD,
  LABS_DECAY_MIN_IDLE_DAYS,
  LABS_DECAY_ZERO_USE_TURNS_THRESHOLD,
  MAX_DAILY_TURN_BUCKETS,
  recordDailyObservedTurn,
  utcDayKey,
} from "./decay-policy.js";

describe("decay-policy", () => {
  const origin = Date.UTC(2026, 11, 1, 12, 0, 0);

  it("caps daily turn buckets to MAX_DAILY_TURN_BUCKETS days and counts strictly after last activity", () => {
    let buckets = recordDailyObservedTurn(undefined, origin);
    for (let day = 1; day <= MAX_DAILY_TURN_BUCKETS + 15; day++) {
      buckets = recordDailyObservedTurn(buckets, origin + day * DAY_MS);
    }
    expect(Object.keys(buckets).length).toBeLessThanOrEqual(MAX_DAILY_TURN_BUCKETS);
    expect(buckets[utcDayKey(origin)]).toBeUndefined();
    const now = origin + (MAX_DAILY_TURN_BUCKETS + 15) * DAY_MS;
    expect(countObservedTurnsAfter(buckets, now - 5 * DAY_MS, now)).toBe(5);
    expect(countObservedTurnsAfter(buckets, now, now)).toBe(0);
  });

  it("keeps fixed 30-day archive behavior when smartDecayEnabled is false", () => {
    const now = origin + 10 * DAY_MS;
    const heavyBuckets = { [utcDayKey(origin + 5 * DAY_MS)]: 500 };
    expect(
      evaluateSkillArchiveDecision({
        nowMs: now,
        lastActivityMs: origin,
        baselineSinceMs: origin,
        useCount: 0,
        cronReferenced: false,
        smartDecayEnabled: false,
        dailyObservedTurns: heavyBuckets,
      }),
    ).toEqual({ archive: false });

    expect(
      evaluateSkillArchiveDecision({
        nowMs: origin + 30 * DAY_MS,
        lastActivityMs: origin,
        baselineSinceMs: origin,
        useCount: 5,
        cronReferenced: false,
        smartDecayEnabled: false,
        dailyObservedTurns: {},
      }),
    ).toMatchObject({ archive: true, reason: "unused for 30 days" });
  });

  it("enforces the 7-day floor, zero-use fast reap, active turn threshold, and 30-day ceiling in Labs decay", () => {
    const manyTurns = { [utcDayKey(origin + 3 * DAY_MS)]: 300 };
    expect(
      evaluateSkillArchiveDecision({
        nowMs: origin + (LABS_DECAY_MIN_IDLE_DAYS - 1) * DAY_MS,
        lastActivityMs: origin,
        baselineSinceMs: origin,
        useCount: 0,
        cronReferenced: false,
        smartDecayEnabled: true,
        dailyObservedTurns: manyTurns,
      }),
    ).toEqual({ archive: false });

    const fiftyTurns = {
      [utcDayKey(origin + 4 * DAY_MS)]: LABS_DECAY_ZERO_USE_TURNS_THRESHOLD,
    };
    expect(
      evaluateSkillArchiveDecision({
        nowMs: origin + LABS_DECAY_MIN_IDLE_DAYS * DAY_MS,
        lastActivityMs: origin,
        baselineSinceMs: origin,
        useCount: 0,
        cronReferenced: false,
        smartDecayEnabled: true,
        dailyObservedTurns: fiftyTurns,
      }),
    ).toMatchObject({ archive: true, reason: expect.stringContaining("never used after 7 days") });

    expect(
      evaluateSkillArchiveDecision({
        nowMs: origin + LABS_DECAY_MIN_IDLE_DAYS * DAY_MS,
        lastActivityMs: origin,
        baselineSinceMs: origin,
        useCount: 3,
        cronReferenced: false,
        smartDecayEnabled: true,
        dailyObservedTurns: fiftyTurns,
      }),
    ).toEqual({ archive: false });

    const activeTurns = {
      [utcDayKey(origin + 4 * DAY_MS)]: LABS_DECAY_ACTIVE_TURNS_THRESHOLD,
    };
    expect(
      evaluateSkillArchiveDecision({
        nowMs: origin + LABS_DECAY_MIN_IDLE_DAYS * DAY_MS,
        lastActivityMs: origin,
        baselineSinceMs: origin,
        useCount: 3,
        cronReferenced: false,
        smartDecayEnabled: true,
        dailyObservedTurns: activeTurns,
      }),
    ).toMatchObject({
      archive: true,
      reason: expect.stringContaining("across 150 observed turns"),
    });

    expect(
      evaluateSkillArchiveDecision({
        nowMs: origin + LABS_DECAY_MIN_IDLE_DAYS * DAY_MS,
        lastActivityMs: origin,
        baselineSinceMs: origin,
        useCount: 0,
        cronReferenced: true,
        smartDecayEnabled: true,
        dailyObservedTurns: activeTurns,
      }),
    ).toEqual({ archive: false });
  });

  it("is monotonic in idle days and elapsed observed turns", () => {
    for (const useCount of [0, 1, 10]) {
      for (const turns of [0, 25, 50, 100, 150, 250]) {
        const buckets = turns > 0 ? { [utcDayKey(origin + 2 * DAY_MS)]: turns } : {};
        let archivedOnce = false;
        for (let days = 0; days <= 35; days++) {
          const decision = evaluateSkillArchiveDecision({
            nowMs: origin + days * DAY_MS,
            lastActivityMs: origin,
            baselineSinceMs: origin,
            useCount,
            cronReferenced: false,
            smartDecayEnabled: true,
            dailyObservedTurns: buckets,
          });
          if (archivedOnce) {
            expect(decision.archive).toBe(true);
          }
          if (decision.archive) {
            archivedOnce = true;
          }
        }
      }
    }
  });

  it("prunes only non-live, non-cron archives older than 30 days when Labs decay is on", () => {
    const archivedAt = origin;
    const readyNow = archivedAt + LABS_ARCHIVE_PRUNE_DAYS * DAY_MS;

    expect(
      evaluateArchivedSkillPruneDecision({
        nowMs: readyNow,
        live: false,
        archivedAtMs: archivedAt,
        newestVersionCreatedAtMs: archivedAt,
        cronReferenced: false,
        smartDecayEnabled: false,
      }),
    ).toEqual({ prune: false });

    expect(
      evaluateArchivedSkillPruneDecision({
        nowMs: readyNow,
        live: true,
        archivedAtMs: archivedAt,
        newestVersionCreatedAtMs: archivedAt,
        cronReferenced: false,
        smartDecayEnabled: true,
      }),
    ).toEqual({ prune: false });

    expect(
      evaluateArchivedSkillPruneDecision({
        nowMs: readyNow,
        live: false,
        archivedAtMs: archivedAt,
        newestVersionCreatedAtMs: archivedAt,
        cronReferenced: true,
        smartDecayEnabled: true,
      }),
    ).toEqual({ prune: false });

    expect(
      evaluateArchivedSkillPruneDecision({
        nowMs: readyNow,
        live: false,
        archivedAtMs: undefined,
        newestVersionCreatedAtMs: archivedAt,
        cronReferenced: false,
        smartDecayEnabled: true,
      }),
    ).toEqual({ prune: false });

    expect(
      evaluateArchivedSkillPruneDecision({
        nowMs: readyNow,
        live: false,
        archivedAtMs: readyNow - DAY_MS,
        newestVersionCreatedAtMs: archivedAt,
        cronReferenced: false,
        smartDecayEnabled: true,
      }),
    ).toEqual({ prune: false });

    expect(
      evaluateArchivedSkillPruneDecision({
        nowMs: archivedAt + (LABS_ARCHIVE_PRUNE_DAYS - 1) * DAY_MS,
        live: false,
        archivedAtMs: archivedAt,
        newestVersionCreatedAtMs: archivedAt,
        cronReferenced: false,
        smartDecayEnabled: true,
      }),
    ).toEqual({ prune: false });

    expect(
      evaluateArchivedSkillPruneDecision({
        nowMs: readyNow,
        live: false,
        archivedAtMs: archivedAt,
        newestVersionCreatedAtMs: archivedAt,
        cronReferenced: false,
        smartDecayEnabled: true,
      }),
    ).toEqual({ prune: true, archivedDays: LABS_ARCHIVE_PRUNE_DAYS });
  });
});
