import { expect, it, vi } from "vitest";
import {
  setupCronRegressionFixtures,
  createCronRegressionState,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { createDefaultProactiveJob } from "../default-proactive-job.js";
import { saveProactiveJobsForTest } from "../proactive-job.test-support.js";
import { loadCronJobsStore, saveCronJobsStore } from "../store.js";
import { cronStoreKey } from "../store/key.js";
import { update } from "./ops-mutations.js";
import { recoverCronRuns } from "./run-recovery.js";
import { ensureLoaded } from "./store.js";

const fixtures = setupCronRegressionFixtures({ prefix: "cron-proactive-upgrade-" });

it.each([true, false])(
  "pauses only the provisioned check before catch-up and remembers enabled=%s",
  async (enabled) => {
    const { storePath } = fixtures.makeStorePath();
    const now = Date.now();
    const job = createDefaultProactiveJob({}, "main", now - 3_600_000);
    await saveProactiveJobsForTest(storePath, [job]);
    job.agentId = undefined;
    job.name = "Customized check";
    const manual = { ...job, id: "manual-check" };
    await saveCronJobsStore(storePath, { version: 1, jobs: [job, manual] });
    const restart = async () => {
      const state = createCronRegressionState({
        storePath,
        nowMs: () => now,
        runIsolatedAgentJob: vi.fn(),
      });
      await recoverCronRuns(state);
      return (await loadCronJobsStore(storePath)).jobs;
    };
    const jobs = await restart();
    expect(jobs[0]?.enabled).toBe(false);
    expect(jobs[0]?.state.nextRunAtMs).toBeUndefined();
    expect(jobs[1]?.enabled).toBe(true);
    const paused = (await restart())[0]!;
    expect(paused.state.proactiveOptInPending).toBe(true);
    const onDefinitionChange = vi.fn();
    const state = createCronRegressionState({
      storePath,
      nowMs: () => now,
      onDefinitionChange,
      runIsolatedAgentJob: vi.fn(),
    });
    await ensureLoaded(state);
    await update(state, paused.id, { enabled });
    expect(onDefinitionChange).toHaveBeenCalledOnce();
    const decided = (await restart())[0]!;
    expect(decided.enabled).toBe(enabled);
    expect(decided.state.proactiveOptInPending).toBeUndefined();
  },
);

it("pauses an overdue legacy definition without an enabled field across restarts", async () => {
  const { storePath } = fixtures.makeStorePath();
  const job = createDefaultProactiveJob({}, "main", Date.now() - 3600000);
  await saveProactiveJobsForTest(storePath, [job]);
  openOpenClawStateDatabase()
    .db.prepare(
      "UPDATE cron_jobs SET job_json = json_remove(job_json, '$.enabled') WHERE store_key = ? AND job_id = ?",
    )
    .run(cronStoreKey(storePath), job.id);
  expect((await loadCronJobsStore(storePath)).jobs[0]?.enabled).toBeUndefined();
  for (let boot = 0; boot < 2; boot++) {
    const state = createCronRegressionState({ storePath, runIsolatedAgentJob: vi.fn() });
    await recoverCronRuns(state);
    const saved = (await loadCronJobsStore(storePath)).jobs[0]!;
    expect(saved.enabled).toBe(false);
    expect(saved.state.nextRunAtMs).toBeUndefined();
    expect(saved.state.proactiveOptInPending).toBe(true);
  }
});
