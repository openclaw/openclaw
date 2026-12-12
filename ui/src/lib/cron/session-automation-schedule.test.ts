// @vitest-environment node
import { expect, it } from "vitest";
import { sessionAutomationSchedule } from "./session-automation-schedule.ts";

it("reports an unrenderable cron schedule without describing execution", () => {
  expect(sessionAutomationSchedule({ kind: "cron", expr: "not-a-cron-expression" })).toBe(
    "Can’t show schedule",
  );
});
