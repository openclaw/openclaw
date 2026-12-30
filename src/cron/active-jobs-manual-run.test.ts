import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isCronJobActive, resetCronActiveJobs } from "./active-jobs.js";
import { cronTestDeps, cronTestJob } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import { setupCronServiceSuite, writeCronStoreSnapshot } from "./service.test-harness.js";
import { createHeldCronRunner } from "./service/ops.test-support.js";
import type { CronJob } from "./types.js";

const { logger, makeStorePath } = setupCronServiceSuite({
  prefix: "openclaw-cron-active-jobs-manual-run-",
  baseTimeIso: "2025-12-13T17:00:00.000Z",
});
let activeCron: CronService;
afterEach(() => activeCron?.stop());

function createManualIsolatedJob(id: string, timeoutSeconds?: number): CronJob {
  const now = Date.parse("2025-12-13T17:00:00.000Z");
  return cronTestJob({
    id,
    schedule: { kind: "cron", expr: "0 18 * * *", tz: "UTC" },
    payload: { kind: "agentTurn", message: "hi", ...(timeoutSeconds ? { timeoutSeconds } : {}) },
    delivery: { mode: "none" },
    state: { nextRunAtMs: now + 3_600_000 },
  });
}

async function startManualRuns(jobs: CronJob[], onIsolatedAgentSetupTimeout?: () => void) {
  const { storePath } = await makeStorePath();
  await writeCronStoreSnapshot({ storePath, jobs });
  const held = createHeldCronRunner(jobs.length);
  activeCron = new CronService(
    cronTestDeps({
      storePath,
      log: logger,
      runIsolatedAgentJob: held.runner,
      onIsolatedAgentSetupTimeout,
    }),
  );
  await activeCron.start();
  return { cron: activeCron, started: held.started, release: held.release };
}

beforeEach(resetCronActiveJobs);

it.each([false, true])("clears a manual run's active marker (throws=%s)", async (fails) => {
  const jobId = "manual-isolated";
  const { cron, started, release } = await startManualRuns([createManualIsolatedJob(jobId)]);
  const run = cron.run(jobId, "force");
  await started;
  expect(isCronJobActive(jobId)).toBe(true);
  if (fails) {
    release.reject(new Error("synthetic inner failure"));
  } else {
    release.resolve({ status: "ok", summary: "ok" });
  }
  await run;
  expect(isCronJobActive(jobId)).toBe(false);
});

it("sends one setup-timeout notification when concurrent manual runs both stall before runner start", async () => {
  const jobIds = ["manual-setup-timeout-first", "manual-setup-timeout-second"] as const;
  const onIsolatedAgentSetupTimeout = vi.fn();
  const { cron, started, release } = await startManualRuns(
    jobIds.map((id) => createManualIsolatedJob(id, 120)),
    onIsolatedAgentSetupTimeout,
  );

  const firstRun = cron.run(jobIds[0], "force");
  const secondRun = cron.run(jobIds[1], "force");
  try {
    await started;
    await vi.advanceTimersByTimeAsync(60_100);
    await Promise.all([firstRun, secondRun]);
    expect(onIsolatedAgentSetupTimeout).toHaveBeenCalledExactlyOnceWith({
      job: expect.objectContaining({ id: expect.stringMatching(/^manual-setup-timeout-/) }),
      error: expect.stringContaining("setup timed out before runner start"),
      timeoutMs: 60_000,
    });
    expect(jobIds.map(isCronJobActive)).toEqual([true, true]);
    release.resolve({ status: "ok", summary: "settled" });
    await cron.waitForIdle();
    await vi.waitFor(() => expect(jobIds.map(isCronJobActive)).toEqual([false, false]));
    expect(onIsolatedAgentSetupTimeout).toHaveBeenCalledOnce();
  } finally {
    release.resolve({ status: "ok", summary: "settled" });
    await Promise.all([firstRun, secondRun]);
    await cron.waitForIdle();
  }
});
