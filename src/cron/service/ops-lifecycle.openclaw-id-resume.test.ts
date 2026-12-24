import { expect, it, vi } from "vitest";
import {
  noopLogger,
  setupCronRegressionFixtures,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import type { CronService } from "../service.js";
import { createCronServiceWithStateForTest } from "../service.test-harness.js";
import { saveCronStore } from "../store.js";

const fixtures = setupCronRegressionFixtures({ prefix: "cron-openclaw-id-resume-" });

it("replays a pending reset suspension when the same stopped scheduler restarts", async () => {
  const { storePath } = fixtures.makeStorePath();
  await saveCronStore(storePath, { version: 1, jobs: [] });
  const scheduler = createTestGatewayScheduler();
  const lineage = { v: 2 as const, clawId: "claw", generation: "g1" };
  const holder: { cron?: CronService } = {};
  const resume = vi.fn(async () => {
    await holder.cron?.suspendOpenClawIdJobs(lineage, () => {});
  });
  const { cron } = createCronServiceWithStateForTest({
    scheduler,
    storePath,
    cronEnabled: true,
    log: noopLogger,
    enqueueSystemEvent: vi.fn(),
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    resumeOpenClawIdSuspension: resume,
  });
  holder.cron = cron;
  try {
    await cron.start();
    cron.stop();
    await cron.waitForIdle();
    await expect(cron.start()).resolves.toBeUndefined();
    expect(resume).toHaveBeenCalledTimes(2);
  } finally {
    cron.stop();
    await scheduler.stop();
  }
});
