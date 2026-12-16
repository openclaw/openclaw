import { expect, it } from "vitest";
import { isCronWithinActiveHours } from "./active-hours.js";
import { makeCronJob } from "./delivery.test-helpers.js";
import {
  computeJobNextRunAtMs,
  computeJobPreviousRunAtOrBeforeMs,
} from "./service/jobs-scheduling.js";
import { resolveDefaultCronStaggerMs } from "./stagger.js";

const hour = Date.parse("2026-02-06T10:00:00Z");
const id = "hourly-job-b";

it.each([
  { expr: "00 * * * *", hours: 1 },
  { expr: "00 0 */2 * * *", hours: 2 },
  { expr: "0 00 */2 * * *", hours: 2 },
  { expr: "00 00 */2 * * *", hours: 2 },
])(
  "keeps saved $expr jobs inside their original minute and staggers new jobs",
  ({ expr, hours }) => {
    const schedule = { kind: "cron" as const, expr, tz: "UTC" };
    const activeHours = { start: "10:00", end: "10:01", timezone: "UTC" };
    const saved = makeCronJob({ id, schedule, activeHours });
    const next = computeJobNextRunAtMs(saved, hour - 1);
    expect(next).toBe(hour);
    expect(isCronWithinActiveHours(activeHours, next!)).toBe(true);
    expect(computeJobPreviousRunAtOrBeforeMs(saved, hour)).toBe(hour);
    expect(computeJobNextRunAtMs(saved, hour)).toBe(hour + hours * 3_600_000);

    const withWindow = (staggerMs: number | undefined) =>
      computeJobNextRunAtMs(makeCronJob({ id, schedule: { ...schedule, staggerMs } }), hour - 1);
    expect(withWindow(resolveDefaultCronStaggerMs(expr))).toBe(hour + 117_612);
    expect(withWindow(0)).toBe(hour);
    expect(withWindow(30_000)).toBe(hour + 27_612);
  },
);
