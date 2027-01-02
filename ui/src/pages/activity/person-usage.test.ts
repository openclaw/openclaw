import { describe, expect, it } from "vitest";
import type { SessionsUsageResult } from "../../../../src/shared/usage-types.js";
import { findPersonUsage, periodDates, projectPersonUsage, usageCurve } from "./person-usage.ts";

type Creator = NonNullable<SessionsUsageResult["aggregates"]["byCreator"]>[number];

const now = new Date(2026, 11, 10, 12).getTime();
const dates = periodDates(7, now);

function creator(
  daily: Array<[string, number]>,
  activity: Array<[string[], number]>,
  id = "profile-priya",
): Creator {
  return {
    key: JSON.stringify(["profile", id]),
    actor: { type: "human", id, identity: { type: "profile", id } },
    totals: {} as Creator["totals"],
    sessionCount: 0,
    daily: daily.map(([date, totalTokens]) => ({ date, totalTokens }) as Creator["daily"][number]),
    sessionActivity: activity.map(([days, sessionCount]) => ({ dates: days, sessionCount })),
  };
}

describe("person usage", () => {
  it("lists local days ending today", () => {
    expect(dates).toEqual([
      "2026-12-04",
      "2026-12-05",
      "2026-12-06",
      "2026-12-07",
      "2026-12-08",
      "2026-12-09",
      "2026-12-10",
    ]);
  });

  it("finds the person's own creator row by profile identity", () => {
    const priya = creator([], []);
    const result = {
      startDate: dates[0],
      endDate: dates.at(-1),
      aggregates: { byCreator: [creator([], [], "profile-maya"), priya] },
    } as unknown as SessionsUsageResult;
    expect(findPersonUsage(result, "profile-priya", dates)).toMatchObject({
      creator: priya,
      incomplete: false,
    });
    expect(findPersonUsage(result, "profile-jonas", dates)).toMatchObject({
      creator: undefined,
      incomplete: false,
    });
    expect(
      findPersonUsage({ ...result, endDate: "2026-12-09" }, "profile-priya", dates),
    ).toBeNull();
    expect(
      findPersonUsage(
        { ...result, aggregates: { ...result.aggregates, byCreator: undefined } },
        "profile-jonas",
        dates,
      ),
    ).toBeNull();
    expect(
      findPersonUsage(
        { ...result, partial: { reason: "time-budget", message: "Budget" } },
        "profile-priya",
        dates,
      ),
    ).toMatchObject({ creator: priya, incomplete: false });
    expect(
      findPersonUsage(
        {
          ...result,
          cacheStatus: { status: "refreshing", cachedFiles: 1, staleFiles: 0, pendingFiles: 1 },
        },
        "profile-priya",
        dates,
      ),
    ).toMatchObject({ creator: priya, incomplete: true });
  });

  it("sums the period, counts each session once, and keeps empty days on the baseline", () => {
    const usage = projectPersonUsage(
      creator(
        [
          ["2026-12-01", 900],
          ["2026-12-05", 100],
          ["2026-12-09", 400],
        ],
        [
          [["2026-12-01"], 4],
          [["2026-12-11"], 5],
          [["2026-12-03", "2026-12-05"], 2],
          [["2026-12-09"], 1],
        ],
      ),
      dates,
      undefined,
    );
    expect(usage.tokens).toBe(500);
    expect(usage.sessions).toBe(3);
    expect(usage.joinedDate).toBeNull();
    expect(usage.days.map((day) => [day.tokens, day.sessions])).toEqual([
      [0, 0],
      [100, 2],
      [0, 0],
      [0, 0],
      [0, 0],
      [400, 1],
      [0, 0],
    ]);
  });

  it("draws nothing before the join date unless usage predates it", () => {
    const joinedAt = new Date(2026, 11, 7, 9).getTime();
    const joined = projectPersonUsage(creator([["2026-12-08", 50]], []), dates, joinedAt);
    expect(joined.joinedDate).toBe("2026-12-07");
    expect(joined.days.map((day) => day.date)).toEqual(dates.slice(3));
    expect(joined.days.map((day) => day.tokens)).toEqual([0, 50, 0, 0]);
    const curve = usageCurve(joined.days, 40);
    expect(curve.points.map((point) => point.x)).toEqual([0, 1 / 3, 2 / 3, 1]);
    expect(curve.line.startsWith("M0.00 39.00 C")).toBe(true);
    const earlier = projectPersonUsage(creator([["2026-12-05", 50]], []), dates, joinedAt);
    expect(earlier.joinedDate).toBeNull();
    expect(earlier.days.map((day) => day.date)).toEqual(dates);
    expect(earlier.tokens).toBe(50);
  });

  it("passes through every value on a square-root scale without overshooting", () => {
    const days = [0, 100, 400, 0].map((tokens, index) => ({
      date: dates[index]!,
      tokens,
      sessions: 0,
    }));
    const curve = usageCurve(days, 40);
    // top 2, bottom 1: zero sits at 39, the maximum at 2, and 100 at half the root of 400.
    expect(curve.points.map((point) => point.y * 40)).toEqual([39, 20.5, 2, 39]);
    expect(curve.line.startsWith("M0.00 39.00 C")).toBe(true);
    const ys = [...curve.line.matchAll(/-?\d+\.\d+ (-?\d+\.\d+)/g)].map((match) =>
      Number(match[1]),
    );
    expect(Math.min(...ys)).toBeGreaterThanOrEqual(2);
    expect(Math.max(...ys)).toBeLessThanOrEqual(39);
    expect(curve.area.endsWith("L1000.00 40 L0.00 40 Z")).toBe(true);
  });

  it("draws every day of a 90-day curve, including a lone day with usage", () => {
    const days = Array.from({ length: 90 }, (_, index) => ({
      date: `d${index}`,
      tokens: index === 44 ? 500 : 0,
      sessions: index === 44 ? 1 : 0,
    }));
    const curve = usageCurve(days, 32);
    const ys = [...curve.line.matchAll(/-?\d+\.\d+ (-?\d+\.\d+)/g)].map((match) =>
      Number(match[1]),
    );
    expect(Math.min(...ys)).toBe(2);
    expect(curve.line.match(/C/g)).toHaveLength(89);
  });

  it("does not invent a second day when a person joins today", () => {
    const usage = projectPersonUsage(undefined, dates, now);
    expect(usage.joinedDate).toBe(dates.at(-1));
    expect(usage.days).toEqual([{ date: dates.at(-1), tokens: 0, sessions: 0 }]);
    const curve = usageCurve(usage.days, 40);
    expect(curve.points).toEqual([{ x: 0, y: 39 / 40 }]);
    expect(curve.line).toBe("");
  });
});
