import { expect, it } from "vitest";
import type { CronJob } from "../types.js";
import { resolveStaleCronDeliveryError } from "./delivery-dispatch-policy.js";

const scheduledAt = Date.parse("2026-12-08T02:00:00Z");
const heldWindow = { start: "08:00", end: "22:00", timezone: "UTC" } as const;

function job(activeHours?: CronJob["activeHours"]): CronJob {
  return { activeHours, state: { nextRunAtMs: scheduledAt } } as unknown as CronJob;
}

function staleError(runStartedAt: string, activeHours?: CronJob["activeHours"]) {
  return resolveStaleCronDeliveryError({
    job: job(activeHours),
    runStartedAt: Date.parse(runStartedAt),
    userTimezone: "UTC",
  });
}

it("does not count an active-hours hold as start lateness", () => {
  expect(staleError("2026-12-08T08:00:00Z", heldWindow)).toBeUndefined();
});

it("still rejects a one-shot that starts more than three hours after its window opened", () => {
  expect(staleError("2026-12-08T11:31:00Z", heldWindow)).toContain("started 211m late");
});

it("keeps the plain lateness guard when no active hours are configured", () => {
  expect(staleError("2026-12-08T06:00:00Z")).toContain("started 240m late");
});
