import { describe, expect, it } from "vitest";
import { evaluateSkillArchiveDecision, recordDailyObservedTurn } from "./decay-policy.js";

const DAY_MS = 24 * 60 * 60_000;
const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

describe("decay-policy", () => {
  const origin = Date.UTC(2026, 11, 1, 12, 0, 0);

  it("caps daily turn buckets to 90 days and counts strictly after last activity", () => {
    let buckets = recordDailyObservedTurn(undefined, origin);
    for (let day = 1; day <= 105; day++) {
      buckets = recordDailyObservedTurn(buckets, origin + day * DAY_MS);
    }
    expect(Object.keys(buckets).length).toBeLessThanOrEqual(90);
    expect(buckets[dayKey(origin)]).toBeUndefined();
    const now = origin + 105 * DAY_MS;
    const decide = (dailyObservedTurns: Record<string, number>) =>
      evaluateSkillArchiveDecision({
        nowMs: now,
        lastActivityMs: now - 7 * DAY_MS,
        baselineSinceMs: origin,
        useCount: 0,
        cronReferenced: false,
        smartDecayEnabled: true,
        dailyObservedTurns,
      });
    const activityDay = dayKey(now - 7 * DAY_MS);
    expect(decide({ ...buckets, [activityDay]: 500 })).toEqual({ archive: false });
    expect(decide({ ...buckets, [activityDay]: 500, [dayKey(now)]: 44 })).toMatchObject({
      archive: true,
      reason: expect.stringContaining("across 50 observed turns"),
    });
  });

  it("keeps fixed 30-day archive behavior when smartDecayEnabled is false", () => {
    const now = origin + 10 * DAY_MS;
    const heavyBuckets = { [dayKey(origin + 5 * DAY_MS)]: 500 };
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
    const manyTurns = { [dayKey(origin + 3 * DAY_MS)]: 300 };
    expect(
      evaluateSkillArchiveDecision({
        nowMs: origin + 6 * DAY_MS,
        lastActivityMs: origin,
        baselineSinceMs: origin,
        useCount: 0,
        cronReferenced: false,
        smartDecayEnabled: true,
        dailyObservedTurns: manyTurns,
      }),
    ).toEqual({ archive: false });

    const fiftyTurns = {
      [dayKey(origin + 4 * DAY_MS)]: 50,
    };
    expect(
      evaluateSkillArchiveDecision({
        nowMs: origin + 7 * DAY_MS,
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
        nowMs: origin + 7 * DAY_MS,
        lastActivityMs: origin,
        baselineSinceMs: origin,
        useCount: 3,
        cronReferenced: false,
        smartDecayEnabled: true,
        dailyObservedTurns: fiftyTurns,
      }),
    ).toEqual({ archive: false });

    const activeTurns = {
      [dayKey(origin + 4 * DAY_MS)]: 150,
    };
    expect(
      evaluateSkillArchiveDecision({
        nowMs: origin + 7 * DAY_MS,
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
        nowMs: origin + 7 * DAY_MS,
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
        const buckets = turns > 0 ? { [dayKey(origin + 2 * DAY_MS)]: turns } : {};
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
});
