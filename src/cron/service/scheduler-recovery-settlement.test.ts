import { setImmediate as nextTurn } from "node:timers/promises";
import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { setupCronRegressionFixtures } from "../../../test/helpers/cron/service-regression-fixtures.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import type { SqliteWorkerReply, SqliteWorkerRequest } from "../../infra/sqlite-worker-contract.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { readCronRunHistoryPageForTests } from "../run-history.test-support.js";
import { createCronServiceWithStateForTest, createNoopLogger } from "../service.test-harness.js";
import { loadCronStore } from "../store.js";
import { readActiveCronRunReceiptsInDatabase } from "../store/run-receipt-read.js";
import type { CronSchedulerResult } from "../store/scheduler-actor.types.js";
import { CRON_ADMISSION_DEFERRED_RECEIPT_ERROR } from "./admission-deferred.js";
import * as runQueue from "./run-queue.js";
import { captureCronSchedulerWakeForTest } from "./scheduler-actor.test-support.js";
import * as serviceStore from "./store.js";
import { DEFAULT_STARTUP_DEFERRED_MISSED_AGENT_JOB_DELAY_MS } from "./timer-constants.js";

const fixtures = setupCronRegressionFixtures({ prefix: "cron-recovery-settlement-" });

const schedulerRecoveryOutcomes = [
  "replacement-loss",
  "stop-during-launch",
  "stop-before-launch",
  "stop-before-adoption",
] as const;

it.for(schedulerRecoveryOutcomes)(
  "keeps accepted replacement work under custody: %s",
  async (outcome, { signal }) => {
    vi.useRealTimers();
    const { storePath } = fixtures.makeStorePath();
    const scheduler = createTestGatewayScheduler("fake-timers");
    let nowMs: number | undefined;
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
      nowMs: () => nowMs ?? Date.now(),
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
    const committed = createDeferred<string>();
    const cancellation = createDeferred();
    let holdCancellation = outcome === "stop-before-adoption";
    let forwardCancellation: (() => void) | undefined;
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
      if (starts && !workers.includes(this)) {
        workers.push(this);
        if (outcome === "stop-before-adoption" && workers.length === 2) {
          const onReply = (reply: SqliteWorkerReply) => {
            if (reply.id !== request.id) {
              return;
            }
            this.off("message", onReply);
            if (!reply.ok || reply.transfer) {
              committed.reject(new Error("replacement did not return a scheduler result"));
              return;
            }
            const result = deserialize(reply.value) as CronSchedulerResult;
            const receiptId = result.accepted[0]?.runReceipt.receiptId;
            if (!receiptId) {
              committed.reject(new Error("replacement did not commit a due receipt"));
              return;
            }
            cron.stop();
            stoppedDrain = state.schedulerDrain;
            committed.resolve(receiptId);
          };
          this.prependListener("message", onReply);
        }
      }
      if (
        holdCancellation &&
        stoppedDrain &&
        request.type === "execute" &&
        deserialize(request.input).type === "cron.cancelRequests"
      ) {
        holdCancellation = false;
        forwardCancellation = () => {
          forwardCancellation = undefined;
          postMessage.call(this, request, transferList);
        };
        cancellation.resolve();
        return;
      }
      postMessage.call(this, request, transferList);
    });
    try {
      await cron.start();
      cron.pauseScheduling();
      const dueAtMs = Date.now();
      const job = await cron.add({
        name: "recovered-long-running-job",
        enabled: true,
        deleteAfterRun: true,
        schedule: { kind: "at", at: new Date(dueAtMs).toISOString() },
        sessionTarget: "main",
        wakeMode: "now",
        payload: { kind: "systemEvent", text: "synthetic held startup run" },
      });
      expect(workers).toHaveLength(1);
      await workers[0]!.terminate();
      cron.resumeScheduling();
      if (outcome === "stop-before-adoption") {
        const atPhase = <T>(name: string, work: PromiseLike<T>) =>
          withinTest(work, signal).catch((error: unknown) => {
            throw new Error(`committed scheduler reply at ${name}: ${String(error)}`, {
              cause: error,
            });
          });
        const receiptId = await atPhase("native startup reply", committed.promise);
        const active = () =>
          readActiveCronRunReceiptsInDatabase(openOpenClawStateDatabase().db, state.deps.storeKey, [
            job.id,
          ]);
        expect(active().map((receipt) => receipt.receiptId)).toEqual([receiptId]);
        expect(runQueue.listLiveCronRunReceiptIds(state)).not.toContain(receiptId);
        await atPhase(
          "cancellation dispatch",
          awaitGateBeforeSettlement(
            cancellation.promise,
            stoppedDrain!,
            "shutdown dropped the committed receipt",
          ),
        );
        void stoppedDrain!.then(() => {
          stoppedDrainSettled = true;
        });
        await nextTurn();
        expect(stoppedDrainSettled).toBe(false);
        expect(runSessionEvent).not.toHaveBeenCalled();
        forwardCancellation!();
        await atPhase("shutdown after cancellation", stoppedDrain!);
        expect(state.schedulerStarted).toBe(false);
        expect(active()).toEqual([]);
        expect(
          readCronRunHistoryPageForTests({ storeKey: state.deps.storeKey, jobId: job.id }).entries,
        ).toMatchObject([
          { jobId: job.id, status: "skipped", error: CRON_ADMISSION_DEFERRED_RECEIPT_ERROR },
        ]);
        const [pending] = (await loadCronStore(storePath)).jobs;
        expect(pending).toMatchObject({ id: job.id, enabled: true });
        expect(pending!.state.nextRunAtMs).toBe(dueAtMs);
        expect(pending!.state.runningReceiptId).toBeUndefined();
        expect(runSessionEvent).not.toHaveBeenCalled();
        finishRun.resolve();
        nowMs = Date.now();
        const catchupAtMs = nowMs + DEFAULT_STARTUP_DEFERRED_MISSED_AGENT_JOB_DELAY_MS;
        const { wake } = await atPhase(
          "public restart",
          captureCronSchedulerWakeForTest(() => cron.start()),
        );
        expect(cron.getJob(job.id)?.state.nextRunAtMs).toBe(dueAtMs);
        expect(cron.getJob(job.id)?.state.admissionDeferred?.retryAtMs).toBe(catchupAtMs);
        nowMs = catchupAtMs - 1;
        await atPhase("tick before catch-up", wake(state));
        await atPhase("early queue drain", runQueue.waitForCronRunQueue(state));
        expect(runSessionEvent).not.toHaveBeenCalled();
        nowMs = catchupAtMs;
        await atPhase("catch-up tick", wake(state));
        await atPhase("catch-up queue drain", runQueue.waitForCronRunQueue(state));
        expect(runSessionEvent).toHaveBeenCalledOnce();
        expect((await loadCronStore(storePath)).jobs).toEqual([]);
        return;
      }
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
      holdCancellation = false;
      forwardCancellation?.();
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
