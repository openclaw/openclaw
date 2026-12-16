import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { setupCronRegressionFixtures } from "../../../test/helpers/cron/service-regression-fixtures.js";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import type { SqliteWorkerRequest } from "../../infra/sqlite-worker-contract.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { createCronServiceWithStateForTest, createNoopLogger } from "../service.test-harness.js";
import { readActiveCronRunReceiptsInDatabase } from "../store/run-receipt-read.js";
import * as runQueue from "./run-queue.js";
import * as serviceStore from "./store.js";

const fixtures = setupCronRegressionFixtures({ prefix: "cron-recovery-settlement-" });

it.for(["replacement-loss", "stop-during-launch", "stop-before-launch"] as const)(
  "keeps accepted replacement work under custody: %s",
  async (outcome, { signal }) => {
    vi.useRealTimers();
    const { storePath } = fixtures.makeStorePath();
    const scheduler = createTestGatewayScheduler("fake-timers");
    const executing = createDeferred();
    const finishRun = createDeferred();
    const finishStartup = createDeferred();
    let startupReturned = false;
    let completed = false;
    let reconnects = 0;
    const reconnected = createDeferred();
    const reconnectedAgain = createDeferred();
    let stoppedDrain: Promise<void> | undefined;
    let stoppedDrainSettled = false;
    const log = createNoopLogger();
    log.info.mockImplementation((_fields, message) => {
      if (message === "cron: scheduler reconnected after native worker loss") {
        reconnects += 1;
        (reconnects === 1 ? reconnected : reconnectedAgain).resolve();
      }
    });
    const runSessionEvent = vi.fn(async () => {
      if (outcome === "stop-during-launch") {
        expect(startupReturned).toBe(false);
        cron.stop();
        stoppedDrain = state.schedulerDrain;
        void stoppedDrain.then(() => {
          stoppedDrainSettled = true;
        });
      }
      executing.resolve();
      finishStartup.resolve();
      await finishRun.promise;
      completed = true;
      return { status: "ok" as const };
    });
    const { cron, state } = createCronServiceWithStateForTest({
      scheduler,
      storePath,
      cronEnabled: true,
      defaultAgentId: "main",
      log,
      enqueueSystemEvent: vi.fn(),
      runSessionEvent,
      runIsolatedAgentJob: vi.fn(),
    });
    const published = createDeferred();
    const notify = serviceStore.runPostPersistCronNotifications;
    const publication =
      outcome === "stop-before-launch"
        ? vi
            .spyOn(serviceStore, "runPostPersistCronNotifications")
            .mockImplementation(async (...args) => {
              await notify(...args);
              const receiptId = state.store?.jobs.find((job) => job.state.runningReceiptId)?.state
                .runningReceiptId;
              if (
                !stoppedDrain &&
                receiptId &&
                runQueue.listLiveCronRunReceiptIds(state).includes(receiptId)
              ) {
                cron.stop();
                stoppedDrain = state.schedulerDrain;
                published.resolve();
              }
            })
        : undefined;
    const launchResult = runQueue.launchCronRunQueueResult;
    const launchBoundary =
      outcome === "stop-during-launch"
        ? vi.spyOn(runQueue, "launchCronRunQueueResult").mockImplementation(async (...args) => {
            await launchResult(...args);
            if (args[1].launches.length > 0) {
              await finishStartup.promise;
              startupReturned = true;
            }
          })
        : undefined;
    const workers: Worker[] = [];
    // oxlint-disable-next-line typescript/unbound-method -- Preserve the real Worker receiver.
    const postMessage = Worker.prototype.postMessage;
    const capture = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
      this: Worker,
      request: SqliteWorkerRequest,
      transferList,
    ) {
      const starts =
        request.type === "execute" && deserialize(request.input).type === "cron.schedulerStart";
      postMessage.call(this, request, transferList);
      if (starts && !workers.includes(this)) {
        workers.push(this);
      }
    });
    try {
      await cron.start();
      cron.pauseScheduling();
      const job = await cron.add({
        name: "recovered-long-running-job",
        enabled: true,
        deleteAfterRun: true,
        schedule: { kind: "at", at: new Date(Date.now()).toISOString() },
        sessionTarget: "main",
        wakeMode: "now",
        payload: { kind: "systemEvent", text: "synthetic held startup run" },
      });
      expect(workers).toHaveLength(1);
      await workers[0]!.terminate();
      cron.resumeScheduling();
      if (outcome === "stop-before-launch") {
        await withinTest(published.promise, signal);
        await withinTest(stoppedDrain!, signal);
        await runQueue.waitForCronRunQueue(state);
        expect(runSessionEvent).not.toHaveBeenCalled();
        expect(
          readActiveCronRunReceiptsInDatabase(openOpenClawStateDatabase().db, state.deps.storeKey, [
            job.id,
          ]),
          "the stopped scheduler kept its adopted receipt active",
        ).toEqual([]);
        return;
      }
      await withinTest(executing.promise, signal);
      expect(workers).toHaveLength(2);
      if (outcome === "stop-during-launch") {
        await withinTest(reconnected.promise, signal);
        expect(startupReturned).toBe(true);
        expect(stoppedDrain).toBeDefined();
        expect(stoppedDrainSettled).toBe(false);
        expect(completed).toBe(false);
        finishRun.resolve();
        await withinTest(stoppedDrain!, signal);
        expect(completed).toBe(true);
        expect(runSessionEvent).toHaveBeenCalledOnce();
      } else {
        await workers[1]!.terminate();
        await withinTest(reconnectedAgain.promise, signal);
        expect(workers).toHaveLength(3);
        expect(reconnects).toBe(2);
        expect(completed).toBe(false);
        expect(runSessionEvent).toHaveBeenCalledOnce();
        finishRun.resolve();
        await runQueue.waitForCronRunQueue(state);
        expect(runSessionEvent).toHaveBeenCalledOnce();
        expect(
          (await cron.list({ includeDisabled: true })).some((entry) => entry.id === job.id),
        ).toBe(false);
      }
    } finally {
      finishRun.resolve();
      finishStartup.resolve();
      publication?.mockRestore();
      launchBoundary?.mockRestore();
      capture.mockRestore();
      cron.stop();
      await state.schedulerDrain;
      await scheduler.stop();
    }
  },
);
