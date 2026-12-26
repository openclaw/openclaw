import { expect, it } from "vitest";
import { resetSchedulePreview } from "../openclaw-id/reset-schedule-preview.js";

it("reports affected active schedules separately from independent active work", () => {
  const jobs = [{ enabled: true }, { enabled: false }, { enabled: true }, { enabled: true }];
  expect(resetSchedulePreview({ enabled: 1, disabled: 1 }, jobs)).toEqual({
    suspended: 1,
    retained: 2,
  });
  expect(resetSchedulePreview({ enabled: 1, disabled: 0 }, undefined)).toBeNull();
  expect(resetSchedulePreview(null, jobs)).toBeNull();
  expect(resetSchedulePreview({ enabled: 4, disabled: 0 }, jobs)).toBeNull();
});
