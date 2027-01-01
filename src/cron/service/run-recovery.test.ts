import { describe, expect, it, vi } from "vitest";
import { ackDelivery } from "../../infra/outbound/delivery-queue-ack.js";
import { claimDeliveryPlatformSendAttempt } from "../../infra/outbound/delivery-queue-platform-lease.js";
import { enqueueDeliveryOnce } from "../../infra/outbound/delivery-queue-storage.js";
import { loadPendingDeliveries } from "../../infra/outbound/delivery-queue.test-helpers.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { executeOpenClawStateWorker } from "../../state/openclaw-state-worker-store.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { cronRunLogEntryToDetail } from "../run-history-detail.js";
import { projectCronRunHistoryPage } from "../run-history.js";
import { createCronExecutionId, DIRECT_CRON_DELIVERY_COMPLETION_RETENTION } from "../run-id.js";
import type { CronRunLogEntry } from "../run-log-types.js";
import { setupCronServiceSuite, writeCronStoreSnapshot } from "../service.test-harness.js";
import { loadCronStore } from "../store.js";
import { cronStoreKey } from "../store/key.js";
import { readCronRunHistoryCandidates, readCronRunHistoryRecords } from "../store/read-only.js";
import type { CronRunReceiptHandle } from "../store/run-receipt.types.js";
import { createCronScheduledRunId } from "../store/run-request-id.js";
import type { CronJob } from "../types.js";
import { start, stop } from "./ops-lifecycle.js";
import { update, updateWithPrecondition } from "./ops-mutations.js";
import { run } from "./ops-run.js";
import stableInterruptedJobs from "./run-recovery-upgrade.fixture.json" with { type: "json" };
import { recoverCronRuns } from "./run-recovery.js";
import { makeCronRecoveryState } from "./run-recovery.test-support.js";
import { createCronServiceState } from "./state.js";
import { ensureLoaded } from "./store.js";
import { resolveCronJobTimeoutMs } from "./timeout-policy.js";
import { authorCronRunCompletion } from "./timer-job-runner.js";

const { logger, makeStorePath } = setupCronServiceSuite({ prefix: "cron-run-recovery-" });
const now = 1_800_000_000_000;

function job(id: string, overrides: Partial<CronJob> = {}): CronJob {
  return {
    id,
    name: id,
    agentId: "main",
    enabled: true,
    createdAtMs: now - 60_000,
    updatedAtMs: now - 60_000,
    schedule: { kind: "every", everyMs: 60_000, anchorMs: now },
    sessionTarget: "isolated",
    wakeMode: "next-heartbeat",
    payload: { kind: "command", argv: ["echo", "synthetic"] },
    delivery: { mode: "none" },
    state: { nextRunAtMs: now },
    ...overrides,
  };
}

async function recoveryStore(jobs: CronJob[]) {
  const { storePath } = await makeStorePath();
  await writeCronStoreSnapshot({ storePath, jobs });
  const context = captureOpenClawStateWorkerContext();
  const storeKey = cronStoreKey(storePath);
  return {
    storePath,
    storeKey,
    context,
    recover: (liveReceiptIds?: string[]) =>
      executeOpenClawStateWorker(context, {
        type: "cron.recoverRuns",
        input: { storeKey, nowMs: now + 1_000, liveReceiptIds },
      }),
    request: (
      entry: CronJob,
      receiptId = `manual:${storeKey}:${entry.id}`,
      requestRunId?: string,
    ) =>
      executeOpenClawStateWorker(context, {
        type: "cron.requestRuns",
        input: {
          storeKey,
          nowMs: now,
          requests: [
            {
              jobId: entry.id,
              receiptId,
              requestRunId,
              configRevision: resolveCronJobConfigRevision(entry),
              mode: "force",
              preserveSchedule: true,
            },
          ],
        },
      }),
    history: async () => {
      const { records } = await readCronRunHistoryCandidates(storeKey);
      return projectCronRunHistoryPage(
        await readCronRunHistoryRecords(
          storeKey,
          records.map((row) => row.id),
        ),
        { storeKey },
      ).entries;
    },
    receiptStatus: (receiptId: string) =>
      openOpenClawStateDatabase()
        .db.prepare("SELECT status FROM cron_run_receipts WHERE receipt_id = ?")
        .get(receiptId),
  };
}

async function activateManual(
  store: Awaited<ReturnType<typeof recoveryStore>>,
  entry: CronJob,
  publicRunId?: string,
) {
  const requested = await store.request(entry, undefined, publicRunId);
  expect(requested.rejected).toEqual([]);
  expect(requested.accepted).toHaveLength(1);
  const request = requested.accepted[0]!;
  const launch = await executeOpenClawStateWorker(store.context, {
    type: "cron.drainQueue",
    input: {
      storeKey: store.storeKey,
      nowMs: now,
      maxConcurrentRuns: 10,
      requests: [
        {
          receiptId: request.runReceipt.receiptId,
          mode: "force",
        },
      ],
    },
  });
  expect(launch.skipped).toEqual([]);
  expect(launch.launches).toHaveLength(1);
  return launch.launches[0]!.runReceipt;
}

async function record(
  store: Awaited<ReturnType<typeof recoveryStore>>,
  receipt: CronRunReceiptHandle,
  entry: {
    status: "ok" | "error";
    error?: string;
    provider?: string;
    errorReason?: CronRunLogEntry["errorReason"];
    diagnostics?: CronRunLogEntry["diagnostics"];
    delivered?: boolean;
    deliveryStatus?: "delivered";
    nextRunAtMs?: number;
  },
  triggerEval?: { fired: boolean; stateChanged: boolean; state?: unknown },
) {
  await executeOpenClawStateWorker(store.context, {
    type: "cron.recordRun",
    input: {
      storeKey: store.storeKey,
      jobId: receipt.jobId,
      runId: `cron:${receipt.jobId}:${now}:${receipt.receiptId}`,
      agentId: receipt.agentId,
      startedAt: now,
      endedAt: now + 500,
      status: entry.status === "ok" ? "succeeded" : "failed",
      detail: cronRunLogEntryToDetail(
        {
          ts: now + 500,
          jobId: receipt.jobId,
          action: "finished",
          runAtMs: now,
          durationMs: 500,
          completionStatus: entry.status === "ok" ? "succeeded" : "failed",
          ...entry,
        },
        { storeKey: store.storeKey, triggerEval },
      ),
    },
  });
}

function diagnostics(ts: number, message: string): NonNullable<CronRunLogEntry["diagnostics"]> {
  return { summary: message, entries: [{ ts, source: "exec", severity: "error", message }] };
}

describe("worker-owned startup recovery", () => {
  it.each([
    "finish",
    "restart again",
    "crash during resume",
    "disable",
    "remove",
    "change owner",
    "disable queued",
    "rename queued",
    "edit then rename",
    "edit then restore",
    "restore before recovery",
    "defer",
    "default agent",
    "exhausted",
  ] as const)("keeps one bounded logical run across restart: %s", async (action) => {
    const entry = job("resume-original", {
      ownerProfileId: "original-owner",
      ...(action === "default agent" ? { agentId: undefined } : {}),
      ...(action === "exhausted"
        ? { schedule: { kind: "at", at: new Date(now).toISOString() } as const }
        : {}),
      payload: { kind: "agentTurn", message: "resume the recorded work", timeoutSeconds: 10 },
    });
    const store = await recoveryStore([entry]);
    const receiptId = createCronScheduledRunId(store.storeKey, entry.id, now);
    await executeOpenClawStateWorker(store.context, {
      type: "cron.requestRuns",
      input: {
        storeKey: store.storeKey,
        nowMs: now,
        defaultAgentId: "main",
        requests: [
          {
            jobId: entry.id,
            receiptId,
            mode: "scheduled",
            scheduledSlotMs: now,
            configRevision: resolveCronJobConfigRevision(entry),
          },
        ],
      },
    });
    let recovered = false;
    const drain = (nowMs = now + 2_000) =>
      executeOpenClawStateWorker(store.context, {
        type: "cron.drainQueue",
        input: {
          storeKey: store.storeKey,
          nowMs,
          defaultAgentId: recovered ? "changed-default" : "main",
          maxConcurrentRuns: 1,
          requests: [],
        },
      });
    const first = (await drain()).launches[0]!;
    const runId = `cron:${entry.id}:${first.runReceipt.startedAtMs}:${receiptId}`;
    const settle = (launch: typeof first, interruptedByRestart: boolean, deferred = false) =>
      executeOpenClawStateWorker(store.context, {
        type: "cron.finalizeRuns",
        input: {
          storeKey: store.storeKey,
          snapshot: {
            nowMs: now + 3_000,
            outcomes: [
              {
                jobId: entry.id,
                job: launch.job,
                runReceipt: launch.runReceipt,
                taskRunId: runId,
                startedAt: launch.runReceipt.startedAtMs,
                endedAt: now + 3_000,
                status: deferred ? "skipped" : interruptedByRestart ? "error" : "ok",
                ...(deferred
                  ? {
                      admissionDeferred: true,
                      executionStarted: false,
                      admissionDeferredReason: "busy" as const,
                    }
                  : {}),
                errorReason: undefined,
                completionStatus: interruptedByRestart ? "failed" : "succeeded",
                error: interruptedByRestart
                  ? "agent run aborted for restart | OPENCLAW_RESTART_ABORT"
                  : undefined,
                interruptedByRestart,
                sessionId: "original-session",
                remainingTimeoutMs: action === "exhausted" ? 0 : 8_000,
                deliveryState: {
                  status: "not-requested",
                  failureNotification: { status: "not-requested" },
                },
              },
            ],
          },
        },
      });
    await settle(first, true);
    if (action === "exhausted") {
      expect((await drain()).launches).toEqual([]);
      const ended = (await loadCronStore(store.storePath)).jobs[0]!;
      expect(ended.enabled).toBe(false);
      expect(ended.state.restartResume).toBeUndefined();
      expect(
        (await readCronRunHistoryCandidates(store.storeKey)).records[0]?.endedAt,
      ).toBeDefined();
      return;
    }
    const suspended = (await readCronRunHistoryCandidates(store.storeKey)).records;
    expect(suspended).toHaveLength(1);
    expect(suspended[0]).toMatchObject({ runId, status: "running" });
    expect(suspended[0]!.endedAt).toBeUndefined();
    expect((await drain()).launches).toEqual([]);
    const saved = (await loadCronStore(store.storePath)).jobs[0]!;
    if (action === "disable") {
      saved.enabled = false;
    }
    if (action === "change owner") {
      saved.ownerProfileId = "replacement-owner";
    }
    await writeCronStoreSnapshot({
      storePath: store.storePath,
      jobs: action === "remove" ? [] : [saved],
    });
    if (action !== "restore before recovery") {
      await store.recover();
    }
    recovered = true;
    if (
      action === "restore before recovery" ||
      action === "rename queued" ||
      action === "edit then rename" ||
      action === "edit then restore"
    ) {
      const state = makeCronRecoveryState(logger, store.storePath, now + 4_000);
      if (action !== "rename queued") {
        await update(state, entry.id, {
          payload: { kind: "agentTurn", message: "Run a different report" },
        });
      }
      await update(
        state,
        entry.id,
        action === "edit then restore" || action === "restore before recovery"
          ? { payload: { kind: "agentTurn", message: "resume the recorded work" } }
          : { name: "Renamed report" },
      );
    }
    if (action === "disable queued") {
      await update(makeCronRecoveryState(logger, store.storePath, now), entry.id, {
        enabled: false,
      });
      expect((await loadCronStore(store.storePath)).jobs[0]!.state.restartResume).toBeUndefined();
    }
    await store.recover();
    const resumed = (await drain()).launches;
    if (
      action === "finish" ||
      action === "rename queued" ||
      action === "restart again" ||
      action === "crash during resume" ||
      action === "defer" ||
      action === "default agent"
    ) {
      expect(resumed).toHaveLength(1);
      if (action === "rename queued") {
        expect(resumed[0]!.job.name).toBe("Renamed report");
        expect(resumed[0]!.runReceipt.receiptId).toBe(first.runReceipt.receiptId);
      } else {
        expect(resumed[0]!.runReceipt).toMatchObject(first.runReceipt);
      }
      expect(resumed[0]!.job.ownerProfileId).toBe("original-owner");
      expect(resumed[0]!.job.state.restartResume).toMatchObject({
        phase: "running",
        sessionId: "original-session",
      });
      expect(resolveCronJobTimeoutMs(resumed[0]!.job)).toBe(8_000);
      expect((await drain()).launches).toEqual([]);
      await settle(first, true);
      expect(
        (await readCronRunHistoryCandidates(store.storeKey)).records[0]?.endedAt,
      ).toBeUndefined();
      if (action === "defer") {
        await settle(resumed[0]!, false, true);
        const deferred = (await loadCronStore(store.storePath)).jobs[0]!;
        expect(deferred.state.restartResume?.phase).toBe("pending");
        expect(store.receiptStatus(receiptId)).toMatchObject({ status: "running" });
        expect((await drain()).launches).toEqual([]);
        const retried = (await drain(deferred.state.admissionDeferred!.retryAtMs)).launches;
        expect(retried).toHaveLength(1);
        expect(retried[0]!.runReceipt).toEqual(first.runReceipt);
        await settle(retried[0]!, false);
      } else if (action !== "crash during resume") {
        await settle(resumed[0]!, action === "restart again");
      }
      await store.recover();
      expect((await drain()).launches).toEqual([]);
      const finished = (await loadCronStore(store.storePath)).jobs[0]!;
      expect(finished.state.restartResume).toBeUndefined();
      expect(finished.state.nextRunAtMs).toBe(
        (action === "restart again" ? now : first.runReceipt.startedAtMs) + 60_000,
      );
    } else {
      expect(resumed).toEqual([]);
    }
    const final = (await readCronRunHistoryCandidates(store.storeKey)).records;
    expect(final).toHaveLength(1);
    expect(final[0]).toMatchObject({ id: suspended[0]!.id, runId });
    expect(final[0]!.endedAt).toBeDefined();
    if (
      action === "edit then rename" ||
      action === "edit then restore" ||
      action === "restore before recovery"
    ) {
      const [terminalRun] = await readCronRunHistoryRecords(store.storeKey, [suspended[0]!.id]);
      expect(terminalRun?.status).toBe("failed");
      expect(terminalRun?.summary).not.toBe("Waiting to resume after Gateway restart.");
    }
    if (
      action === "finish" ||
      action === "defer" ||
      action === "default agent" ||
      action === "rename queued"
    ) {
      expect(final[0]!.status).toBe("succeeded");
      expect((await store.history())[0]!.summary).toContain("Resumed after restart");
    }
    if (action === "disable queued") {
      await update(makeCronRecoveryState(logger, store.storePath, now + 5_000), entry.id, {
        enabled: true,
      });
      const enabled = (await loadCronStore(store.storePath)).jobs[0]!;
      const nextRunAtMs = enabled.state.nextRunAtMs!;
      const nextReceiptId = createCronScheduledRunId(store.storeKey, entry.id, nextRunAtMs);
      await executeOpenClawStateWorker(store.context, {
        type: "cron.requestRuns",
        input: {
          storeKey: store.storeKey,
          nowMs: nextRunAtMs,
          defaultAgentId: "main",
          requests: [
            {
              jobId: entry.id,
              receiptId: nextReceiptId,
              mode: "scheduled",
              scheduledSlotMs: nextRunAtMs,
              configRevision: resolveCronJobConfigRevision(enabled),
            },
          ],
        },
      });
      const next = (await drain(nextRunAtMs)).launches;
      expect(next).toHaveLength(1);
      expect(next[0]!.runReceipt.receiptId).not.toBe(receiptId);
      expect(next[0]!.job.state.restartResume).toBeUndefined();
      expect(resolveCronJobTimeoutMs(next[0]!.job)).toBe(10_000);
    }
  });
  it("keeps the scheduled retry when an early manual one-shot run is interrupted", async () => {
    const retryAtMs = now + 30_000;
    const entry = job("pending-retry", {
      schedule: { kind: "at", at: new Date(now - 1_000).toISOString() },
      state: { lastRunAtMs: now - 1_000, lastRunStatus: "error", nextRunAtMs: retryAtMs },
    });
    const store = await recoveryStore([entry]);
    const manual = await activateManual(store, entry);
    await store.recover();

    expect(store.receiptStatus(manual.receiptId)).toMatchObject({ status: "interrupted" });
    expect((await loadCronStore(store.storePath)).jobs[0]).toMatchObject({
      enabled: true,
      state: { lastDeliveryStatus: "unknown", nextRunAtMs: retryAtMs },
    });
  });

  it("keeps a paused retry non-runnable after an interrupted Run now", async () => {
    const retryAtMs = now + 30_000;
    const entry = job("paused-retry", {
      schedule: { kind: "at", at: new Date(now - 1_000).toISOString() },
      deleteAfterRun: false,
      payload: { kind: "agentTurn", message: "check" },
      state: { lastRunAtMs: now - 1_000, lastRunStatus: "error", nextRunAtMs: retryAtMs },
    });
    const store = await recoveryStore([entry]);
    const paused = await update(makeCronRecoveryState(logger, store.storePath, now), entry.id, {
      enabled: false,
    });
    const manual = await activateManual(store, paused);
    await store.recover();
    const [recovered] = (await loadCronStore(store.storePath)).jobs;
    expect(store.receiptStatus(manual.receiptId)).toMatchObject({ status: "interrupted" });
    expect(recovered).toMatchObject({
      enabled: false,
      state: { lastDeliveryStatus: "not-requested", forcePreservedNextRunAtMs: retryAtMs },
    });
    expect(recovered?.state.nextRunAtMs).toBeUndefined();

    const late = makeCronRecoveryState(logger, store.storePath, retryAtMs + 1);
    await expect(run(late, entry.id, "force")).resolves.toMatchObject({ ran: true });
    expect((await update(late, entry.id, { enabled: true })).state.nextRunAtMs).toBeUndefined();
    await expect(run(late, entry.id, "due")).resolves.toMatchObject({ ran: false });
    expect(late.deps.runIsolatedAgentJob).toHaveBeenCalledOnce();
  });

  it("can re-enable a transferred one-shot after startup recovery", async () => {
    const entry = job("completed", {
      ownerProfileId: "creator",
      enabled: false,
      schedule: { kind: "at", at: new Date(now - 1_000).toISOString() },
      deleteAfterRun: false,
      state: { lastRunAtMs: now - 1_000, lastRunStatus: "ok" },
    });
    const { storePath } = await recoveryStore([entry]);
    const state = makeCronRecoveryState(logger, storePath, now);
    await update(
      state,
      entry.id,
      { ownerProfileId: "recipient" },
      { saver: { profileId: "recipient" } },
    );

    try {
      await start(state);
      const schedule = { kind: "every", everyMs: 86_400_000 } as const;
      await updateWithPrecondition(state, entry.id, { enabled: true, schedule }, (current) => {
        expect(current.ownerProfileId).toBe("recipient");
      });
      expect((await loadCronStore(storePath)).jobs[0]).toMatchObject({
        ownerProfileId: "recipient",
        enabled: true,
        schedule,
      });
    } finally {
      stop(state);
      await state.schedulerDrain;
    }
  });

  it("keeps recovered rows resident and observes a later in-process write", async () => {
    const entry = job("resident-recovery");
    const store = await recoveryStore([entry]);
    const receipt = await activateManual(store, entry);
    expect((await store.recover([receipt.receiptId])).interruptedRuns).toEqual([]);
    const state = makeCronRecoveryState(logger, store.storePath, now + 1_000);
    await ensureLoaded(state);
    await recoverCronRuns(state);

    const resident = state.store;
    expect(resident?.jobs[0]?.state).toMatchObject({
      lastRunStatus: "error",
      lastError: "cron: job interrupted by gateway restart",
    });
    expect(resident?.jobs[0]?.state.runningAtMs).toBeUndefined();
    await ensureLoaded(state);
    expect(state.store).toBe(resident);

    const recovered = (await loadCronStore(store.storePath)).jobs[0]!;
    await writeCronStoreSnapshot({
      storePath: store.storePath,
      jobs: [{ ...recovered, name: "updated after recovery" }],
    });
    await ensureLoaded(state);
    expect(state.store?.jobs[0]?.name).toBe("updated after recovery");
    expect(state.store?.jobs[0]?.state).toEqual(recovered.state);
  });

  it.each([
    ["resumes a paused run", "recurring", true, undefined, 1],
    ["resumes a paused run after a save", "recurring", true, "rename", 1],
    ["does not resume a paused run whose task changed", "recurring", true, "message", 0],
    ["retries a one-shot stopped mid-run", "oneShot", false, undefined, 1],
    ["retries a one-shot stopped mid-run after a save", "oneShot", false, "rename", 1],
    ["does not retry a one-shot whose task changed", "oneShot", false, "message", 0],
  ] as const)("%s from 2026.12.21", async (_name, kind, paused, change, launches) => {
    const stable = stableInterruptedJobs[kind];
    const store = await recoveryStore([
      { ...stable.job, state: { nextRunAtMs: now } } as unknown as CronJob,
    ]);
    const entry = (await loadCronStore(store.storePath)).jobs[0]!;
    const receiptId = createCronScheduledRunId(store.storeKey, entry.id, now);
    await executeOpenClawStateWorker(store.context, {
      type: "cron.requestRuns",
      input: {
        storeKey: store.storeKey,
        nowMs: now,
        requests: [
          {
            jobId: entry.id,
            receiptId,
            mode: "scheduled",
            scheduledSlotMs: now,
            configRevision: resolveCronJobConfigRevision(entry),
          },
        ],
      },
    });
    const drain = async (nowMs: number) =>
      (
        await executeOpenClawStateWorker(store.context, {
          type: "cron.drainQueue",
          input: { storeKey: store.storeKey, nowMs, maxConcurrentRuns: 1, requests: [] },
        })
      ).launches;
    const settle = (launch: Awaited<ReturnType<typeof drain>>[number], interrupted: boolean) =>
      executeOpenClawStateWorker(store.context, {
        type: "cron.finalizeRuns",
        input: {
          storeKey: store.storeKey,
          snapshot: {
            nowMs: now + 3_000,
            outcomes: [
              {
                jobId: entry.id,
                job: launch.job,
                runReceipt: launch.runReceipt,
                taskRunId: `cron:${entry.id}:${launch.runReceipt.startedAtMs}:${launch.runReceipt.receiptId}`,
                startedAt: launch.runReceipt.startedAtMs,
                endedAt: now + 3_000,
                status: interrupted ? "error" : "ok",
                errorReason: undefined,
                completionStatus: interrupted ? "failed" : "succeeded",
                error: interrupted
                  ? "agent run aborted for restart | OPENCLAW_RESTART_ABORT"
                  : undefined,
                interruptedByRestart: interrupted,
                sessionId: "original-session",
                remainingTimeoutMs: 8_000,
                deliveryState: {
                  status: "not-requested",
                  failureNotification: { status: "not-requested" },
                },
              },
            ],
          },
        },
      });
    const first = (await drain(now + 500))[0]!;
    if (paused) {
      await settle(first, true);
    }
    const { db } = openOpenClawStateDatabase();
    const { state: _state, ...definition } = stable.job;
    db.prepare("UPDATE cron_jobs SET job_json = ? WHERE job_id = ?").run(
      JSON.stringify(
        change === "message"
          ? { ...definition, payload: { ...definition.payload, message: "Run a different report" } }
          : definition,
      ),
      entry.id,
    );
    db.prepare("UPDATE cron_run_receipts SET config_revision = ? WHERE receipt_id = ?").run(
      stable.config,
      receiptId,
    );
    if (change === "rename") {
      const saved = (await loadCronStore(store.storePath)).jobs[0]!;
      await writeCronStoreSnapshot({
        storePath: store.storePath,
        jobs: [{ ...saved, updatedAtMs: now + 600 }],
      });
      expect(
        db.prepare("SELECT job_json FROM cron_jobs WHERE job_id = ?").get(entry.id)?.job_json,
      ).not.toContain("operatorSource");
    }
    await store.recover();
    const recovered = (await loadCronStore(store.storePath)).jobs[0]!;
    if (kind === "oneShot") {
      expect(recovered.enabled).toBe(launches === 1);
    }
    const runs = [];
    for (let nowMs = now + 1_000; nowMs <= now + 600_000; nowMs += 30_000) {
      if (kind === "oneShot") {
        const due = (await loadCronStore(store.storePath)).jobs[0];
        if (due?.enabled && due.state.nextRunAtMs !== undefined && due.state.nextRunAtMs <= nowMs) {
          await executeOpenClawStateWorker(store.context, {
            type: "cron.requestRuns",
            input: {
              storeKey: store.storeKey,
              nowMs,
              requests: [
                {
                  jobId: due.id,
                  receiptId: createCronScheduledRunId(
                    store.storeKey,
                    due.id,
                    due.state.nextRunAtMs,
                  ),
                  mode: "scheduled",
                  scheduledSlotMs: due.state.nextRunAtMs,
                  configRevision: resolveCronJobConfigRevision(due),
                },
              ],
            },
          });
        }
      }
      for (const launch of await drain(nowMs)) {
        runs.push(launch);
        await settle(launch, false);
      }
    }
    expect(runs).toHaveLength(launches);
    if (paused && launches === 1) {
      expect(runs[0]!.runReceipt.receiptId).toBe(receiptId);
    }
  });

  it.each([
    ["sent after startup recovery", "recurring", ["recover", "send"], undefined, true],
    ["sent before startup recovery", "recurring", ["send", "recover"], undefined, true],
    ["sent after a save", "recurring", ["recover", "save", "send"], undefined, true],
    ["of a finished run", "recurring", ["finish", "send"], undefined, true],
    ["of a finished one-shot", "oneShot", ["finish", "send"], undefined, true],
    ["of a finished one-shot after a save", "oneShot", ["finish", "save", "send"], undefined, true],
    ["of a changed task", "recurring", ["recover", "send"], "message", false],
    ["of a changed task, sent first", "recurring", ["send", "recover"], "message", false],
    [
      "of a task changed after the update",
      "recurring",
      ["recover", "edit", "send"],
      undefined,
      false,
    ],
  ] as const)(
    "sends an announcement queued by 2026.12.21 once: %s",
    async (_name, kind, steps, change, delivered) => {
      const stable = stableInterruptedJobs[kind];
      const store = await recoveryStore([
        { ...stable.job, state: { nextRunAtMs: now } } as unknown as CronJob,
      ]);
      const entry = (await loadCronStore(store.storePath)).jobs[0]!;
      const receipt = await activateManual(store, entry);
      const { db } = openOpenClawStateDatabase();
      const { state: _state, ...definition } = stable.job;
      const finished = steps[0] === "finish";
      if (finished) {
        await record(store, receipt, { status: "ok" });
        await store.recover();
        const { state, enabled } = (await loadCronStore(store.storePath)).jobs[0]!;
        Object.assign(definition, { enabled });
        expect(state.lastRunAtMs).toBe(receipt.startedAtMs);
        expect(state.lastDeliveryStatus).toBe("unknown");
      }
      db.prepare("UPDATE cron_jobs SET job_json = ? WHERE job_id = ?").run(
        JSON.stringify(
          change === "message"
            ? { ...definition, payload: { ...definition.payload, message: "Run another report" } }
            : definition,
        ),
        entry.id,
      );
      db.prepare(
        "UPDATE cron_run_receipts SET config_revision = ?, delivery_attempt_state = 'started' WHERE receipt_id = ?",
      ).run(stable.config, receipt.receiptId);
      db.exec("DELETE FROM delivery_queue_entries");
      await enqueueDeliveryOnce(
        {
          channel: "telegram",
          to: "123",
          payloads: [{ text: "queued before the update" }],
          queuePolicy: "required",
          completionRetention: DIRECT_CRON_DELIVERY_COMPLETION_RETENTION,
          cronRunReceipt: {
            receiptId: receipt.receiptId,
            storeKey: store.storeKey,
            jobId: entry.id,
            startedAtMs: receipt.startedAtMs,
            configRevision: stable.config,
            scheduleActivatedAtMs: null,
          },
        },
        `${DIRECT_CRON_DELIVERY_COMPLETION_RETENTION.idPrefix}${createCronExecutionId(entry.id, receipt.startedAtMs)}:telegram::123:`,
      );
      let sent = 0;
      const send = async () => {
        for (const { id } of await loadPendingDeliveries()) {
          const claim = await claimDeliveryPlatformSendAttempt(id);
          expect(claim).toBeDefined();
          sent += 1;
          await ackDelivery(id, undefined, {
            expectedPlatformSendAttemptId: claim!,
            confirmedDelivery: {},
          });
        }
      };
      const save = async (overrides: Partial<CronJob>) => {
        const saved = (await loadCronStore(store.storePath)).jobs[0]!;
        await writeCronStoreSnapshot({
          storePath: store.storePath,
          jobs: [{ ...saved, ...overrides, updatedAtMs: now + 2_000 }],
        });
      };
      const notifications = [];
      for (const step of steps) {
        if (step === "send") {
          await send();
        } else if (step === "recover") {
          notifications.push(...(await store.recover()).notifications);
        } else if (step === "save") {
          await save({});
        } else if (step === "edit") {
          await save({ payload: { kind: "agentTurn", message: "Run another report" } });
        }
      }
      const settled = (await loadCronStore(store.storePath)).jobs[0]!.state;
      notifications.push(...(await store.recover()).notifications);
      await send();
      expect(sent).toBe(1);
      expect(settled.restartRetryConsumed).toBeUndefined();
      expect(notifications).toEqual([]);
      expect(settled.consecutiveErrors ?? 0).toBe(0);
      expect(settled.lastFailureAlertAtMs).toBeUndefined();
      expect(settled.lastDelivered).toBe(delivered);
      expect(settled.lastDeliveryStatus).toBe(delivered ? "delivered" : "unknown");
    },
  );

  it.each(["at", "every"] as const)(
    "records an interrupted %s run without counting a failure or replaying its uncertain payload",
    async (kind) => {
      const entry = job("interrupted", {
        schedule:
          kind === "at"
            ? { kind: "at", at: new Date(now).toISOString() }
            : { kind: "every", everyMs: 60_000, anchorMs: now },
        state: {
          nextRunAtMs: now,
          consecutiveErrors: 9,
          lastRunAtMs: now - 60_000,
          lastRunStatus: "error",
          lastDiagnosticSummary: "previous failure",
          lastDiagnostics: diagnostics(now - 60_000, "previous failure"),
        },
        failureAlert: { after: 1, cooldownMs: 0 },
      });
      const store = await recoveryStore([entry]);
      await activateManual(store, entry, "acknowledged-manual-run");
      const previous = (await loadCronStore(store.storePath)).jobs[0]!.state;
      expect(previous.lastDiagnosticSummary).toBe("previous failure");
      expect(previous.lastDiagnostics).toEqual(entry.state.lastDiagnostics);
      const runCommandJob = vi.fn();
      const onEvent = vi.fn();
      const state = createCronServiceState({
        scheduler: createTestGatewayScheduler(),
        storePath: store.storePath,
        cronEnabled: true,
        nowMs: () => now + 1_000,
        log: logger,
        enqueueSystemEvent: vi.fn(),
        runIsolatedAgentJob: vi.fn(),
        runCommandJob,
        onEvent,
      });
      try {
        await start(state);
        expect((await loadCronStore(store.storePath)).jobs[0]).toMatchObject({
          enabled: kind !== "at",
          state: {
            lastRunStatus: "error",
            lastError: "cron: job interrupted by gateway restart",
            consecutiveErrors: 9,
            lastFailureNotificationDeliveryStatus: "not-requested",
          },
        });
        expect(await store.history()).toMatchObject([
          {
            runId: "acknowledged-manual-run",
            status: "error",
            deliveryStatus: "unknown",
          },
        ]);
        const recovered = (await loadCronStore(store.storePath)).jobs[0]!;
        expect(recovered.state.lastRunAtMs).toBe(now);
        expect(recovered.state.lastDiagnosticSummary).toBeUndefined();
        expect(recovered.state.lastDiagnostics).toBeUndefined();
        expect(recovered.state.nextRunAtMs).toBe(kind === "at" ? undefined : now + 3_601_000);
        expect(recovered.state.autoDisabled).toBeUndefined();
        expect(recovered.state.failureAlertIncident).toBeUndefined();
        expect(state.deps.enqueueSystemEvent).not.toHaveBeenCalled();
        expect(runCommandJob).not.toHaveBeenCalled();
        expect(onEvent.mock.calls.filter(([event]) => event.action === "finished")).toHaveLength(1);
        stop(state);
        await state.schedulerDrain;
        await start(state);
        expect(await store.history()).toHaveLength(1);
        expect(runCommandJob).not.toHaveBeenCalled();
      } finally {
        stop(state);
        await state.schedulerDrain;
      }
    },
  );

  it("finishes an existing legacy history row while preserving the acknowledged public ID", async () => {
    const entry = job("legacy-active");
    const store = await recoveryStore([entry]);
    const receipt = await activateManual(store, entry, "legacy-public-run");
    await record(store, receipt, { status: "ok" });
    const internalRunId = `cron:${entry.id}:${now}:${receipt.receiptId}`;
    openOpenClawStateDatabase()
      .db.prepare(
        "UPDATE task_runs SET status = 'running', ended_at = NULL, detail_json = ? WHERE runtime = 'cron' AND run_id = ?",
      )
      .run(JSON.stringify({ storeKey: store.storeKey }), internalRunId);
    const previous = (await readCronRunHistoryCandidates(store.storeKey)).records.find(
      (row) => row.runId === internalRunId,
    )!;
    expect(previous.endedAt).toBeUndefined();
    await store.recover();
    const { records: rows } = await readCronRunHistoryCandidates(store.storeKey, entry.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: previous.id, runId: internalRunId, status: "failed" });
    expect(
      projectCronRunHistoryPage(rows, { storeKey: store.storeKey, runId: "legacy-public-run" })
        .entries,
    ).toMatchObject([{ status: "error", runId: "legacy-public-run" }]);
  });

  it.each([false, true])(
    "keeps durable accounting when the active job row is missing (recorded result: %s)",
    async (recorded) => {
      const entry = job("removed-active");
      const store = await recoveryStore([entry]);
      const receipt = await activateManual(store, entry, "removed-manual-run");
      if (recorded) {
        await record(store, receipt, {
          status: "ok",
          delivered: true,
          deliveryStatus: "delivered",
        });
      }
      await writeCronStoreSnapshot({ storePath: store.storePath, jobs: [] });
      const before = await store.history();
      const outcome = await store.recover();
      expect(outcome.jobs).toEqual([]);
      if (recorded) {
        expect(await store.history()).toEqual(before);
        expect(outcome.interruptedRuns).toEqual([]);
      } else {
        expect(await store.history()).toMatchObject([
          {
            jobId: entry.id,
            runId: "removed-manual-run",
            status: "error",
            error: "cron: job interrupted by gateway restart",
          },
        ]);
        expect(outcome.interruptedRuns).toMatchObject([
          { jobId: entry.id, runId: "removed-manual-run" },
        ]);
      }
      expect(store.receiptStatus(receipt.receiptId)).toMatchObject({
        status: recorded ? "ok" : "interrupted",
      });
      await store.recover();
      expect(await store.history()).toHaveLength(1);
    },
  );

  it.each([undefined, "timeout"] as const)(
    "restores the recorded failure reason %s without changing history or replaying notices",
    async (errorReason) => {
      const entry = job("recorded-failure", { failureAlert: { after: 1, cooldownMs: 0 } });
      const current = diagnostics(now, "current failure");
      const store = await recoveryStore([entry]);
      const receipt = await activateManual(store, entry);
      await record(store, receipt, {
        status: "error",
        error: "internal_error from provider",
        diagnostics: current,
        provider: "anthropic",
        errorReason,
        nextRunAtMs: now + 60_000,
      });
      const before = await store.history();
      const outcome = await store.recover();
      expect(outcome.jobs[0]?.state.lastErrorReason).toBe(errorReason);
      expect(outcome.jobs[0]?.state.lastDiagnosticSummary).toBe(current.summary);
      expect(outcome.jobs[0]?.state.lastDiagnostics).toEqual(current);
      expect(outcome.jobs[0]?.state.nextRunAtMs).toBe(now + 60_000);
      expect(outcome.notifications).toEqual([]);
      expect(await store.history()).toEqual(before);
      expect(store.receiptStatus(receipt.receiptId)).toMatchObject({ status: "error" });
    },
  );

  it("settles a recorded timeout receipt after restart without recording the outcome twice", async () => {
    const entry = job("recorded-pending-timeout");
    const store = await recoveryStore([entry]);
    const receipt = await activateManual(store, entry);
    await executeOpenClawStateWorker(store.context, {
      type: "cron.finalizeRuns",
      input: {
        storeKey: store.storeKey,
        snapshot: {
          nowMs: now + 500,
          outcomes: [
            authorCronRunCompletion(entry, {
              jobId: entry.id,
              job: entry,
              runReceipt: receipt,
              executionPending: true,
              status: "error" as const,
              error: "cron: job execution timed out",
              errorReason: "timeout" as const,
              startedAt: now,
              endedAt: now + 500,
            }),
          ],
        },
      },
    });
    const beforeJob = (await loadCronStore(store.storePath)).jobs[0];
    const beforeHistory = await store.history();
    expect(beforeHistory).toHaveLength(1);
    await store.recover([receipt.receiptId]);
    expect(store.receiptStatus(receipt.receiptId)).toMatchObject({ status: "running" });
    const result = await store.recover();
    expect(result.interruptedRuns).toEqual([]);
    expect((await loadCronStore(store.storePath)).jobs[0]).toEqual(beforeJob);
    expect(await store.history()).toEqual(beforeHistory);
    expect(store.receiptStatus(receipt.receiptId)).toMatchObject({ status: "error" });
    await store.recover();
    expect(await store.history()).toEqual(beforeHistory);
  });

  it.each(["temporary", "lasting"] as const)(
    "preserves the recorded next check of a %s one-shot",
    async (lifetime) => {
      const entry = job("continue", {
        schedule: { kind: "at", at: new Date(now).toISOString() },
        lifetime,
        deleteAfterRun: false,
      });
      const store = await recoveryStore([entry]);
      const receipt = await activateManual(store, entry);
      await record(store, receipt, {
        status: "ok",
        delivered: true,
        deliveryStatus: "delivered",
        nextRunAtMs: now + 60000,
      });
      const outcome = await store.recover();
      expect(outcome.jobs[0]).toMatchObject({ enabled: true, state: { nextRunAtMs: now + 60000 } });
      expect(outcome.jobs[0]?.state.retiredAtMs).toBeUndefined();
    },
  );

  it("restores a recorded result and primary delivery before one-shot deletion", async () => {
    const entry = job("complete", {
      schedule: { kind: "at", at: new Date(now).toISOString() },
      deleteAfterRun: true,
    });
    const store = await recoveryStore([entry]);
    const receipt = await activateManual(store, entry);
    await record(store, receipt, { status: "ok", delivered: true, deliveryStatus: "delivered" });
    const outcome = await store.recover();
    expect(outcome.removedJobIds).toEqual([entry.id]);
    expect(outcome.interruptedRuns).toEqual([]);
    expect((await loadCronStore(store.storePath)).jobs).toEqual([]);
    expect(await store.history()).toMatchObject([{ status: "ok", delivered: true }]);
  });

  it("preserves a replacement one-shot committed while its prior run was active", async () => {
    const entry = job("replacement", { schedule: { kind: "at", at: new Date(now).toISOString() } });
    const store = await recoveryStore([entry]);
    await activateManual(store, entry);
    await executeOpenClawStateWorker(store.context, {
      type: "cron.mutateJobs",
      input: {
        storeKey: store.storeKey,
        jobMutation: {
          kind: "update",
          id: entry.id,
          patch: { schedule: { kind: "at", at: new Date(now + 60_000).toISOString() } },
          options: { captured: false },
        },
        snapshot: { nowMs: now + 100 },
      },
    });
    const outcome = await store.recover();
    expect(outcome.jobs[0]).toMatchObject({ enabled: true, state: { nextRunAtMs: now + 60_000 } });
    expect(outcome.interruptedRuns).toHaveLength(1);
  });

  it("retains timed queued work but skips a request whose transient context was lost", async () => {
    const timed = job("timed");
    const manual = job("manual");
    const store = await recoveryStore([timed, manual]);
    await store.request(timed, createCronScheduledRunId(store.storeKey, timed.id, now));
    await store.request(manual);
    const outcome = await store.recover();
    expect(outcome.jobs.find((entry) => entry.id === timed.id)?.state.queuedAtMs).toBe(now);
    expect(outcome.jobs.find((entry) => entry.id === manual.id)?.state.queuedAtMs).toBeUndefined();
    expect(await store.history()).toMatchObject([
      {
        jobId: manual.id,
        status: "skipped",
        error: "cron: queued request lost its launch context",
      },
    ]);
  });

  it("rolls back history and receipt retirement if the interrupted job cannot commit", async () => {
    const entry = job("rollback");
    const store = await recoveryStore([entry]);
    await activateManual(store, entry);
    const db = openOpenClawStateDatabase().db;
    db.exec(`CREATE TRIGGER reject_recovery BEFORE UPDATE ON cron_jobs
      WHEN NEW.job_id = 'rollback' BEGIN SELECT RAISE(ABORT, 'injected recovery failure'); END`);
    try {
      await expect(store.recover()).rejects.toThrow("injected recovery failure");
      expect((await loadCronStore(store.storePath)).jobs[0]?.state.runningAtMs).toBe(now);
      expect(await store.history()).toEqual([]);
    } finally {
      db.exec("DROP TRIGGER reject_recovery");
    }
    expect((await store.recover()).interruptedRuns).toHaveLength(1);
    expect(await store.history()).toHaveLength(1);
  });
});
