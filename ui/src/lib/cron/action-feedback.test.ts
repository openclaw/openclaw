// @vitest-environment node
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { createCronJob } from "../../test-helpers/cron.ts";
import { createStateWithRequest } from "./cron.test-support.ts";
import * as cron from "./index.ts";

it.each([
  { action: "run", selection: "same" },
  { action: "toggle", selection: "other" },
  { action: "toggle", selection: "other", code: "CRON_JOB_CHANGED" },
  { action: "remove", selection: "overview" },
])("attributes a failed $action after selecting $selection ($code)", async (scenario) => {
  const { action, selection, code } = scenario;
  const alpha = createCronJob("alpha", "alpha", { displayName: "alpha display name" });
  const beta = createCronJob("beta", "beta");
  const response = createDeferred<unknown>();
  const state = createStateWithRequest(
    vi.fn(() => response.promise),
    { cronJobs: [alpha, beta] },
  );
  cron.startCronEdit(state, alpha);
  const mutation =
    action === "run"
      ? cron.runCronJob(state, alpha.id)
      : action === "toggle"
        ? cron.toggleCronJob(state, alpha, false)
        : cron.removeCronJob(state, alpha);
  expect(state.cronMutations.size).toBe(1);
  if (selection === "other") {
    cron.startCronEdit(state, beta);
  } else if (selection === "overview") {
    cron.cancelCronEdit(state, null);
  }
  const { cronEditingJob: selected, cronForm: form } = state;
  state.cronJobs = [beta];
  response.reject(
    Object.assign(new Error("Synthetic action unavailable"), code ? { details: { code } } : {}),
  );
  const outcome = await mutation;
  if (action === "run") {
    expect(outcome).toBe(cron.getCronFeedback(state, "cronError"));
  }
  const message = code
    ? "Your change wasn’t applied because this automation changed on the Gateway. Open it to check the latest settings, then try again."
    : "Synthetic action unavailable";
  expect(cron.getCronFeedback(state, "cronError")).toBe(
    selection === "same" ? message : `alpha display name: ${message}`,
  );
  expect(state.cronEditingJob).toBe(selected);
  expect(state.cronForm).toBe(form);
  expect(state.cronMutations.size).toBe(0);
});

const outcomes = [
  ["queued", "Run queued. Run ID: run-due", true, "cronNotice"],
  ["already-running", "This automation is already running.", false, "cronNotice"],
  ["stopped", "The scheduler is stopped.", false, "cronError"],
  [
    "invalid-spec",
    "OpenClaw couldn’t start this automation with its saved settings. Activity history may show a skipped entry for this attempt.",
    true,
    "cronError",
  ],
] as const;
it.each(outcomes)("reports %s with history refresh", async (reason, message, refresh, field) => {
  const request = vi.fn(async (method: string) => {
    if (method === "cron.runs" && reason === "queued") {
      throw new Error("run history refresh unavailable");
    }
    return method === "cron.run"
      ? reason === "queued"
        ? { ok: true, enqueued: true, runId: "run-due" }
        : { ok: true, ran: false, reason }
      : method === "cron.runs"
        ? { entries: [], total: 0, offset: 0, limit: 50, hasMore: false }
        : {};
  });
  const state = createStateWithRequest(request, { cronRunsScope: "job", cronRunsJobId: "job" });
  expect(await cron.runCronJob(state, "job")).toBeUndefined();
  expect(cron.getCronFeedback(state, "cronError")).toBe(
    field === "cronError" ? `job: ${message}` : null,
  );
  if (field === "cronNotice") {
    expect(cron.getCronFeedback(state, "cronNotice")).toBe(`job: ${message}`);
  }
  expect(request).toHaveBeenCalledWith("cron.run", { id: "job", mode: "force" });
  if (refresh) {
    expect(request).toHaveBeenCalledWith("cron.runs", expect.objectContaining({ id: "job" }));
  } else {
    expect(request).not.toHaveBeenCalledWith("cron.runs", expect.anything());
  }
});
