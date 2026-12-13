import { expect, it } from "vitest";
import { flush } from "../../test-helpers/solid-settle.ts";
import {
  createCronViewJob as createJob,
  renderCronView as renderView,
} from "./view.test-support.ts";

it("distinguishes automatic shutdown from a manual pause in detail", async () => {
  const job = createJob("auto-disabled", {
    enabled: false,
    state: {
      autoDisabled: { reason: "consecutive-failures", atMs: 10, consecutiveErrors: 10 },
      lastRunStatus: "error",
      lastError: "Provider rejected the request",
      lastDiagnosticSummary: "No response was recorded",
    },
  });
  const container = await renderView({ editingJob: job, detailTab: "history" });
  expect(container.querySelector('[data-test-id="cron-toggle-enabled"]')?.textContent).toContain(
    "Auto-disabled",
  );
  // The raw cause stays collapsed until asked for.
  expect(container.querySelector(".cron-error-details__text")).toBeNull();
  container
    .querySelector<HTMLButtonElement>('[data-test-id="cron-failure-details-toggle"]')!
    .click();
  flush();
  const warning = container.querySelector(".cron-failure-details");
  expect(warning?.textContent).toContain("Provider rejected the request");
  expect(warning?.textContent).toContain("No response was recorded");
  expect(warning?.textContent).toContain("Check for completed actions before running again");
  expect(warning?.textContent).not.toContain("Paused");
});

it("does not flag a manually paused historical error as an active failure", async () => {
  const job = createJob("paused", {
    enabled: false,
    state: { lastRunStatus: "error", lastError: "Historical failure" },
  });
  const container = await renderView({ editingJob: job, detailTab: "history" });
  expect(container.querySelector('[data-test-id="cron-toggle-enabled"]')?.textContent).toContain(
    "Paused",
  );
  expect(container.querySelector(".cron-failure-details")).toBeNull();
});

it("does not imply that a recurring failure with a next run has stopped", async () => {
  const job = createJob("recurring", {
    state: {
      lastRunStatus: "error",
      nextRunAtMs: Date.UTC(2026, 10, 5),
      lastError: "Temporary provider failure",
    },
  });
  const container = await renderView({ editingJob: job, detailTab: "history" });
  const warning = container.querySelector(".cron-failure-details");
  expect(warning?.textContent).toContain("Next run is scheduled");
  expect(warning?.textContent).not.toContain("No further run");
  expect(warning?.textContent).not.toContain("will not retry");
});

it("shows a run already in progress rather than implying that scheduling stopped", async () => {
  const job = createJob("running", {
    state: { lastRunStatus: "error", runningAtMs: 10, lastError: "Previous failure" },
  });
  const container = await renderView({ editingJob: job, detailTab: "history" });
  const warning = container.querySelector(".cron-failure-details");
  expect(warning?.textContent).toContain("A new run is in progress");
  expect(warning?.textContent).not.toContain("No further run");
});

it("labels a retained outcome as the previous run's while a new run is going", async () => {
  const cases = [
    {
      state: { lastRunStatus: "error", lastError: "Previous failure" },
      title: "Previous run failed",
    },
    {
      state: {
        lastMeaningfulResult: { outcome: "needs_attention", summary: "Check two chats", atMs: 1 },
      },
      title: "Previous run: Needs attention",
    },
  ] as const;
  for (const { state, title } of cases) {
    const container = await renderView({
      editingJob: createJob("running", { state: { ...state, runningAtMs: 10 } }),
      detailTab: "history",
    });
    const notice = container.querySelector(".cron-failure-details");
    expect(notice?.querySelector("strong")?.textContent).toBe(title);
    // The retained outcome belongs to the previous run: it must not read as an active alert.
    expect(notice?.getAttribute("role")).toBe("status");
    expect(notice?.classList.contains("cron-failure-details--previous")).toBe(true);
    expect(notice?.textContent).toContain("A new run is in progress");
  }
});

it("keeps an active outcome an alert when no run is going", async () => {
  const container = await renderView({
    editingJob: createJob("settled", {
      state: { lastRunStatus: "error", lastError: "Provider rejected the request" },
    }),
    detailTab: "history",
  });
  const notice = container.querySelector(".cron-failure-details");
  expect(notice?.getAttribute("role")).toBe("alert");
  expect(notice?.classList.contains("cron-failure-details--previous")).toBe(false);
  expect(notice?.querySelector("strong")?.textContent).toBe("Last run failed");
});
