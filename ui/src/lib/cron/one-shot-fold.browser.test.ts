import type { CDPSession } from "@vitest/browser-playwright";
import { afterEach, expect, it } from "vitest";
import { cdp } from "vitest/browser";
import { createCronJob, cronJobsListResponse } from "../../test-helpers/cron.ts";
import { createMethodRequest, createStateWithRequest } from "./cron.test-support.ts";
import { addCronJob, startCronClone } from "./index.ts";

function setTimezone(timezoneId: string) {
  const session: CDPSession = cdp();
  return session.send("Emulation.setTimezoneOverride", { timezoneId });
}

afterEach(() => setTimezone(""));

it.each([
  ["America/New_York", "2024-11-03T01:", 0, "-04:00", "-05:00"],
  ["Australia/Lord_Howe", "2024-04-07T01:", 30, "+11:00", "+10:30"],
] as const)(
  "honors an edited repeated minute when cloning in %s",
  async (zone, hour, start, early, late) => {
    for (let sample = 0; sample < 4; sample++) {
      const minute = start + ((17 + 13 * sample) % (60 - start));
      const local = hour + String(minute).padStart(2, "0");
      const at = new Date(local + late).toISOString();
      const job = createCronJob("source", "Reminder", {
        enabled: false,
        schedule: { kind: "at", at },
      });
      const request = createMethodRequest({
        "cron.add": { job: { id: "copy" } },
        "cron.list": cronJobsListResponse(),
      });
      const state = createStateWithRequest(request);

      await setTimezone("UTC");
      startCronClone(state, job);
      await setTimezone(zone);
      // Typing the source's *new-zone* minute is an edit, not an untouched field.
      state.cronForm.scheduleAt = local;
      await addCronJob(state);
      const create = request.mock.calls.find(([method]) => method === "cron.add")?.[1];
      expect(create, `${at} → ${local} in ${zone}`).toMatchObject({
        schedule: { kind: "at", at: new Date(local + early).toISOString() },
      });
    }
  },
);
