import { expect, it, vi } from "vitest";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { buildCronCommandBody } from "../run-prompt.js";
import {
  createCronServiceWithStateForTest,
  setupCronServiceSuite,
} from "../service.test-harness.js";
import { loadCronStore, saveCronStore } from "../store.js";
import { createReloadCronJob, STORE_TEST_NOW } from "../store.test-support.js";
import type { CronJob } from "../types.js";
import { findJobOrThrow } from "./jobs-scheduling.js";
import { ensureLoaded } from "./store.js";

const { logger, makeStorePath } = setupCronServiceSuite({ prefix: "cron-resolve-attention" });

async function createView(storePath: string) {
  const onEvent = vi.fn();
  const view = createCronServiceWithStateForTest({
    scheduler: createTestGatewayScheduler(),
    storePath,
    cronEnabled: true,
    defaultAgentId: "main",
    log: logger,
    nowMs: () => STORE_TEST_NOW,
    enqueueSystemEvent: vi.fn(),
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    onEvent,
  });
  await ensureLoaded(view.state);
  return { ...view, onEvent };
}

async function blockedJob(atMs: number) {
  const { storePath } = await makeStorePath();
  const job = createReloadCronJob({
    state: {
      lastRunStatus: "ok",
      lastRunAtMs: atMs,
      lastMeaningfulResult: { outcome: "blocked", summary: "API returned 500", atMs },
    },
  });
  await saveCronStore(storePath, { version: 1, jobs: [job] });
  return { storePath, job };
}

const retained = (job: CronJob) => job.state.lastMeaningfulResult;

it("resolves the shown blocker for every view, persists it and notifies clients", async () => {
  const { storePath, job } = await blockedJob(STORE_TEST_NOW - 5_000);
  const writer = await createView(storePath);
  const otherClient = await createView(storePath);

  const updated = await writer.cron.updateWithPrecondition(
    job.id,
    { resolveAttentionAtMs: STORE_TEST_NOW - 5_000 },
    () => undefined,
  );

  // A restarted Gateway reads the store; another view reloads it.
  const restarted = await createView(storePath);
  await ensureLoaded(otherClient.state);
  for (const result of [
    updated,
    findJobOrThrow(otherClient.state, job.id),
    findJobOrThrow(restarted.state, job.id),
    (await loadCronStore(storePath)).jobs[0]!,
  ]) {
    expect(retained(result)).toBeUndefined();
    expect(result.state.lastRunAtMs).toBe(STORE_TEST_NOW - 5_000);
    expect(result).not.toHaveProperty("resolveAttentionAtMs");
  }
  expect(writer.onEvent).toHaveBeenCalledWith(
    expect.objectContaining({ action: "updated", jobId: job.id }),
  );
});

it("keeps a newer blocker than the one the operator saw", async () => {
  const { storePath, job } = await blockedJob(STORE_TEST_NOW - 1_000);
  const writer = await createView(storePath);

  const updated = await writer.cron.updateWithPrecondition(
    job.id,
    { resolveAttentionAtMs: STORE_TEST_NOW - 5_000 },
    () => undefined,
  );

  expect(retained(updated)?.atMs).toBe(STORE_TEST_NOW - 1_000);
  expect(retained((await loadCronStore(storePath)).jobs[0]!)?.outcome).toBe("blocked");
});

it("drops the resolved blocker from the next run's prompt", async () => {
  const { storePath, job } = await blockedJob(STORE_TEST_NOW - 5_000);
  const writer = await createView(storePath);
  const prompt = async (current: CronJob) =>
    (
      await buildCronCommandBody({
        job: { ...current, payload: { kind: "agentTurn", message: "Check the stock API." } },
        cfg: {},
        message: "Check the stock API.",
        baseSessionKey: "cron:stock-api",
        formattedTime: "2026-12-03T00:00:00Z",
        timeLine: "Current time: 2026-12-03T00:00:00Z",
      })
    ).commandBody;
  expect(await prompt(job)).toContain("Previous meaningful automation result");

  const resolved = await writer.cron.updateWithPrecondition(
    job.id,
    { resolveAttentionAtMs: STORE_TEST_NOW - 5_000 },
    () => undefined,
  );

  expect(await prompt(resolved)).not.toContain("Previous meaningful automation result");
  expect(await prompt(resolved)).not.toContain("API returned 500");
});
