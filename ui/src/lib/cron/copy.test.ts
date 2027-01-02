// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { createCronJob } from "../../test-helpers/cron.ts";
import { createStateWithRequest } from "./cron.test-support.ts";
import { addCronJob, getCronFeedback, runCronJob, startCronEdit, toggleCronJob } from "./index.ts";

afterEach(() => vi.restoreAllMocks());

it("localizes missing revisions and queued run feedback at the action owner", async () => {
  const translate = vi.spyOn(i18n, "t");
  const job = createCronJob("job", "Job", { configRevision: undefined });
  const request = vi.fn(async (): Promise<unknown> => undefined);
  const state = createStateWithRequest(request);
  await toggleCronJob(state, job, false);
  expect.soft(translate).toHaveBeenCalledWith("cron.missingConfigRevision", undefined);
  expect(getCronFeedback(state, "cronError")).toContain(i18n.t("cron.missingConfigRevision"));
  expect(request).not.toHaveBeenCalled();

  request.mockResolvedValueOnce({ ok: true, ran: true, enqueued: true, runId: "Run-ID" });
  await runCronJob(state, job.id);
  expect.soft(translate).toHaveBeenCalledWith("cron.runQueued", { runId: "Run-ID" });
  expect(getCronFeedback(state, "cronNotice")).toContain(
    i18n.t("cron.runQueued", { runId: "Run-ID" }),
  );
});

it.each([
  {
    loadFails: false,
    message:
      "The owner or an administrator changed this automation while you were editing. Your edits are still here. Saving again keeps the other changes, except where they clash with yours.",
  },
  {
    loadFails: true,
    message:
      "This automation changed, but the latest version couldn’t load. Your edits are still here. Try again.",
  },
])(
  "localizes stale save recovery feedback (load fails: $loadFails)",
  async ({ loadFails, message }) => {
    const translate = vi.spyOn(i18n, "t");
    const job = createCronJob("job", "Job", { configRevision: "stale" });
    const request = vi.fn(async (method: string) => {
      if (method === "cron.update") {
        throw Object.assign(new Error("changed"), { details: { code: "CRON_JOB_CHANGED" } });
      }
      if (method === "cron.get") {
        if (loadFails) {
          throw new Error("load failed");
        }
        return { ...job, configRevision: "current" };
      }
      return {};
    });
    const state = createStateWithRequest(request);
    state.cronJobs = [job];
    startCronEdit(state, job);
    state.cronForm.name = "Draft";
    state.cronFormEdited = true;
    await addCronJob(state);
    if (loadFails) {
      expect.soft(translate).toHaveBeenCalledWith("cron.changedOnGatewayLoadFailed", undefined);
    } else {
      expect.soft(translate).toHaveBeenCalledWith("cron.saveConflict", { name: "" });
    }
    expect(state.cronForm.name).toBe("Draft");
    expect(state.cronEditingJob?.configRevision).toBe(loadFails ? "stale" : "current");
    expect(getCronFeedback(state, loadFails ? "cronError" : "cronNotice")).toBe(message);
  },
);
