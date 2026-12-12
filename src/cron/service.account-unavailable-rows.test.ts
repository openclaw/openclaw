import { afterEach, expect, it, vi } from "vitest";
import { makeCronJob } from "./delivery.test-helpers.js";
import { cronTestDeps } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import { setupCronServiceSuite, writeCronStoreSnapshot } from "./service.test-harness.js";
import { loadCronStore } from "./store.js";

const { logger, makeStorePath } = setupCronServiceSuite({ prefix: "openclaw-cron-account-row-" });
let cron: CronService | undefined;
afterEach(() => cron?.stop());

// Earlier main builds paused a job whose recorded account was gone. Those rows stay readable,
// and enabling one returns it to the current rules: a sign-in failure no longer disables it.
it("lists, re-enables and runs a job an earlier build disabled for its account", async () => {
  const { storePath } = await makeStorePath();
  await writeCronStoreSnapshot({
    storePath,
    jobs: [
      makeCronJob({
        id: "account-paused",
        enabled: false,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        payload: { kind: "agentTurn", message: "report" },
        delivery: { mode: "none" },
        state: {
          autoDisabled: {
            reason: "account-unavailable",
            atMs: Date.now() - 60_000,
            consecutiveErrors: 1,
          },
          lastRunStatus: "error",
        },
      }),
    ],
  });
  const runIsolatedAgentJob = vi.fn(async () => ({
    status: "error" as const,
    error: "No account is signed in.",
    errorClassification: { kind: "reason" as const, reason: "auth" as const },
  }));
  cron = new CronService(cronTestDeps({ storePath, log: logger, runIsolatedAgentJob }));
  await cron.start();

  expect(await cron.list({ includeDisabled: true })).toEqual([
    expect.objectContaining({
      id: "account-paused",
      enabled: false,
      state: expect.objectContaining({
        autoDisabled: expect.objectContaining({ reason: "account-unavailable" }),
      }),
    }),
  ]);
  await cron.update("account-paused", { enabled: true });
  await cron.run("account-paused", "force");

  expect(runIsolatedAgentJob).toHaveBeenCalledOnce();
  const stored = (await loadCronStore(storePath)).jobs[0];
  expect(stored?.enabled).toBe(true);
  expect(stored?.state.autoDisabled).toBeUndefined();
  expect(stored?.state.lastRunStatus).toBe("error");
});
