import { expect, it, vi } from "vitest";
import {
  setupCronRegressionFixtures,
  createCronRegressionState,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import { createDefaultProactiveJob } from "../default-proactive-job.js";
import { saveProactiveJobsForTest } from "../proactive-job.test-support.js";
import { loadCronJobsStore, saveCronJobsStore } from "../store.js";
import { recoverCronRuns } from "./run-recovery.js";
import type { CronServiceDeps } from "./state.js";

const fixtures = setupCronRegressionFixtures({ prefix: "cron-proactive-upgrade-" });

it("pauses only the provisioned check before catch-up and preserves a later opt-in", async () => {
  const { storePath } = fixtures.makeStorePath();
  const now = Date.now();
  const job = createDefaultProactiveJob({}, "main", now - 3_600_000);
  await saveProactiveJobsForTest(storePath, [job]);
  job.agentId = undefined;
  job.name = "Customized check";
  const manual = { ...job, id: "manual-check" };
  await saveCronJobsStore(storePath, { version: 1, jobs: [job, manual] });
  const enqueueSessionEvent = vi
    .fn<NonNullable<CronServiceDeps["enqueueSessionEvent"]>>()
    .mockResolvedValue({ ok: true });
  const restart = async () => {
    const state = createCronRegressionState({
      storePath,
      nowMs: () => now,
      enqueueSessionEvent,
      runIsolatedAgentJob: vi.fn(),
    });
    await recoverCronRuns(state);
    return (await loadCronJobsStore(storePath)).jobs;
  };
  const jobs = await restart();
  expect(jobs[0]?.enabled).toBe(false);
  expect(jobs[0]?.state.nextRunAtMs).toBeUndefined();
  expect(jobs[1]?.enabled).toBe(true);
  expect(enqueueSessionEvent).toHaveBeenCalledWith(
    expect.stringContaining(`openclaw automations enable ${job.id}`),
    expect.objectContaining({ agentId: "main", noticeOnlyKey: `cron-proactive-opt-in:${job.id}` }),
  );
  await saveCronJobsStore(storePath, { version: 1, jobs: [job, manual] });
  expect((await restart())[0]?.enabled).toBe(true);
  expect(enqueueSessionEvent).toHaveBeenCalledTimes(1);
});

it.each([true, false])(
  "retries only undelivered notices for initially enabled checks (enabled=%s)",
  async (enabled) => {
    const { storePath } = fixtures.makeStorePath();
    const job = createDefaultProactiveJob({}, "main", Date.now(), 60000, { enabled });
    await saveProactiveJobsForTest(storePath, [job]);
    const enqueueSessionEvent = vi
      .fn<NonNullable<CronServiceDeps["enqueueSessionEvent"]>>()
      .mockResolvedValueOnce({ ok: false, error: "No owner conversation" })
      .mockResolvedValue({ ok: true });
    for (let i = 0; i < 3; i++) {
      const state = createCronRegressionState({
        storePath,
        enqueueSessionEvent,
        runIsolatedAgentJob: vi.fn(),
      });
      await recoverCronRuns(state);
      expect((await loadCronJobsStore(storePath)).jobs[0]?.enabled).toBe(false);
    }
    expect(enqueueSessionEvent).toHaveBeenCalledTimes(enabled ? 2 : 0);
  },
);
