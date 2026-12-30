import { expect, it } from "vitest";
import { resolveCronJobConfigRevision } from "./config-revision.js";
import { cronTestDeps, cronTestJob } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import { setupCronServiceSuite, writeCronStoreSnapshot } from "./service.test-harness.js";

const { logger, makeStorePath } = setupCronServiceSuite();

it("preserves a job edited after its removal revision was reviewed", async () => {
  const { storePath } = await makeStorePath();
  const job = cronTestJob({
    id: "claw-schedule",
    name: "Template schedule",
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Daily report" },
    delivery: { mode: "none" },
  });
  await writeCronStoreSnapshot({ storePath, jobs: [job] });
  const cron = new CronService(cronTestDeps({ storePath, log: logger, nowMs: undefined }));
  try {
    const reviewedRevision = resolveCronJobConfigRevision(job);
    const edited = await cron.update(job.id, { name: "Operator schedule" });

    await expect(cron.remove(job.id, { expectedConfigRevision: reviewedRevision })).rejects.toThrow(
      "no longer matches the loaded version",
    );
    expect((await cron.readJob(job.id))?.name).toBe("Operator schedule");

    await expect(
      cron.remove(job.id, { expectedConfigRevision: resolveCronJobConfigRevision(edited) }),
    ).resolves.toEqual({ ok: true, removed: true });
    expect(await cron.readJob(job.id)).toBeUndefined();
  } finally {
    cron.stop();
  }
});
