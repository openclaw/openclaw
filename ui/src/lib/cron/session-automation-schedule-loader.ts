import { createMemo } from "solid-js";
import type { CronJob } from "../../api/types.ts";
import { nonCronSessionAutomationSchedule } from "./session-automation-schedule-non-cron.ts";

export function createSessionAutomationSchedule() {
  const formatter = createMemo(
    async () => {
      const { sessionAutomationSchedule } = await import("./session-automation-schedule.ts");
      return sessionAutomationSchedule;
    },
    { lazy: true },
  );
  return (schedule: CronJob["schedule"]): string =>
    schedule.kind === "cron" ? formatter()(schedule) : nonCronSessionAutomationSchedule(schedule);
}
