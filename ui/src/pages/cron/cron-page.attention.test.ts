import { expect, it, onTestFinished } from "vitest";
import type { CronJob, CronRunLogEntry } from "../../api/types.ts";
import { expectCalls } from "./cron-assertions.test-support.ts";
import { waitForCronPage } from "./cron-page.test-support.tsx";
import { cronRpc, emitEvent, mountCronPage } from "./cron-rpc.test-support.ts";
import { createCronViewJob, cronRunsResponse } from "./view.test-support.ts";

function mountAttention(job: () => CronJob, runs: CronRunLogEntry[] = []) {
  const request = cronRpc({ "cron.get": job, "cron.runs": () => cronRunsResponse(runs) });
  const { page, gateway } = mountCronPage(request);
  onTestFinished(() => page.remove());
  return { page, gateway, request };
}

it("updates an open job's recorded attention across quiet runs, recovery and errors", async () => {
  let job = createCronViewJob("source-check", {
    state: {
      lastRunStatus: "ok",
      lastRunAtMs: 10,
      lastMeaningfulResult: { outcome: "blocked", summary: "Source access required", atMs: 11 },
    },
  });
  const { page, request, gateway } = mountAttention(() => structuredClone(job));
  const warning = () => page.querySelector(".cron-failure-details");
  const publish = async (state: Partial<typeof job.state>) => {
    job = { ...job, state: { ...job.state, ...state }, updatedAtMs: job.updatedAtMs + 1 };
    emitEvent(gateway, "cron", {
      action: "finished",
      jobId: job.id,
      status: job.state.lastRunStatus,
      error: job.state.lastError,
      job: structuredClone(job),
    });
    await page.settle();
  };
  page.routeSearch = `?job=${job.id}`;
  await waitForCronPage(() => expect(warning()?.textContent).toContain("Source access required"));
  const selectedJob = page.cron.cronEditingJob;
  const blockedPanel = warning();
  for (const lastRunAtMs of [20, 30]) {
    await publish({ lastRunAtMs });
    expect(warning()?.textContent).toContain("Source access required");
    expect(warning()).toBe(blockedPanel);
    expect(page.querySelector('[data-test-id="cron-review-failed-run"]')).toBeNull();
  }
  await publish({
    lastMeaningfulResult: { outcome: "blocked", summary: "Source permission expired", atMs: 35 },
  });
  await waitForCronPage(() =>
    expect(warning()?.textContent).toContain("Source permission expired"),
  );
  expect(warning()?.textContent).not.toContain("Source access required");
  expect(warning()).toBe(blockedPanel);
  expect(page.cron.cronEditingJob).toBe(selectedJob);
  for (const outcome of ["progress", "done"] as const) {
    await publish({ lastMeaningfulResult: { outcome, summary: "Source processed", atMs: 40 } });
    await waitForCronPage(() => expect(warning()).toBeNull());
  }
  await publish({
    lastMeaningfulResult: { outcome: "needs_attention", summary: "Choose the source", atMs: 50 },
  });
  await waitForCronPage(() => expect(warning()?.textContent).toContain("Choose the source"));
  const attentionPanel = warning();
  await publish({ lastRunStatus: "error", lastError: "Execution interrupted" });
  await waitForCronPage(() => expect(warning()?.textContent).toContain("Last run failed"));
  expect(warning()?.textContent).not.toContain("Choose the source");
  expect(warning()).toBe(attentionPanel);
  page.querySelector<HTMLButtonElement>('[data-test-id="cron-failure-details-toggle"]')!.click();
  await page.settle();
  expect(warning()?.textContent).toContain("Execution interrupted");
  const diagnostics = page.querySelector(".cron-error-details__text");
  await publish({ lastError: "Retry budget exhausted" });
  await waitForCronPage(() => expect(warning()?.textContent).toContain("Retry budget exhausted"));
  expect(warning()?.textContent).not.toContain("Execution interrupted");
  expect(warning()).toBe(attentionPanel);
  expect(page.querySelector(".cron-error-details__text")).toBe(diagnostics);
  expect(page.cron.cronEditingJob).toBe(selectedJob);
  expectCalls(request, ["cron.run", "cron.update"], 0);
});

it("opens a job-only failure link on its history and reviews the failed run on request", async () => {
  const job = createCronViewJob("failed-once", {
    schedule: { kind: "at", at: "2026-11-01T10:00:00.000Z" },
    state: {
      lastRunStatus: "error",
      lastRunAtMs: 10,
      lastError: "Run interrupted before completion",
    },
  });
  const { page, request } = mountAttention(
    () => job,
    [
      {
        jobId: job.id,
        runId: "receipt-1",
        runAtMs: 10,
        ts: 11,
        action: "finished",
        status: "error",
        error: job.state.lastError,
      },
    ],
  );
  page.routeSearch = `?job=${job.id}`;
  // An automation opens on its prompt and history; the failure sits under the prompt.
  await waitForCronPage(() =>
    expect(
      page.querySelector('.cron-page[data-view="detail"] .cron-failure-details'),
    ).not.toBeNull(),
  );
  const warning = () => page.querySelector<HTMLElement>(".cron-failure-details");
  page.querySelector<HTMLButtonElement>('[data-test-id="cron-failure-details-toggle"]')!.click();
  await page.settle();
  expect(warning()?.textContent).toContain(job.state.lastError);
  expect(warning()?.textContent).toContain("No further run is scheduled");
  expect(page.querySelector(".cron-run-entry--highlighted")).toBeNull();
  page.querySelector<HTMLButtonElement>('[data-test-id="cron-review-failed-run"]')?.click();
  await page.settle();
  expect(page.querySelector(".cron-run-entry--highlighted")).not.toBeNull();
  expectCalls(request, ["cron.run", "cron.update"], 0);
  expect(request).toHaveBeenCalledWith(
    "cron.runs",
    expect.objectContaining({ runId: "cron:failed-once:10" }),
  );
});

it("keeps an explicit older run link instead of replacing it with the latest failure", async () => {
  const job = createCronViewJob("failed-job", {
    state: { lastRunStatus: "error", lastRunAtMs: 20, lastError: "Latest failure" },
  });
  const { page, request } = mountAttention(() => job);
  page.routeSearch = "?job=failed-job&run=older-receipt";
  await waitForCronPage(() =>
    expect(request).toHaveBeenCalledWith(
      "cron.runs",
      expect.objectContaining({ runId: "older-receipt" }),
    ),
  );
  await waitForCronPage(() =>
    expect(page.querySelector('[data-test-id="cron-failure-details-toggle"]')).not.toBeNull(),
  );
  page.querySelector<HTMLButtonElement>('[data-test-id="cron-failure-details-toggle"]')!.click();
  await page.settle();
  expect(page.querySelector(".cron-failure-details")?.textContent).toContain("Latest failure");
  expect(request).not.toHaveBeenCalledWith(
    "cron.runs",
    expect.objectContaining({ runId: "cron:failed-job:20" }),
  );
});

it("opens an attention job without a recorded run id on its history, leaving it unrun", async () => {
  const job = createCronViewJob("missing-run-id", {
    state: { lastRunStatus: "error", lastError: "Run failed" },
  });
  const { page, request } = mountAttention(() => job);
  await page.settle();
  page.routeSearch = `?job=${job.id}`;
  await waitForCronPage(() =>
    expect(page.querySelector('.cron-page[data-view="detail"]')).not.toBeNull(),
  );
  expectCalls(request, ["cron.run", "cron.update"], 0);
  page.closePanel();
  const paused = createCronViewJob("paused-job", {
    enabled: false,
    state: { lastRunStatus: "error", lastRunAtMs: 10 },
  });
  page.selectJob(paused);
  await page.settle();
  expect(page.querySelector('.cron-page[data-view="detail"]')).not.toBeNull();
  expect(page.querySelector(".cron-failure-details")).toBeNull();
});
