import { expect, it, vi } from "vitest";
import { createDueIsolatedJob } from "../../../test/helpers/cron/service-regression-fixtures.js";
import {
  observeHostDataSql,
  trackSqliteStatementExecutions,
} from "../../../test/helpers/sqlite-statement-execution-counter.js";
import * as bundledChannels from "../../channels/plugins/bundled.js";
import { runWithSqliteWorkerStateContext as withWorkerState } from "../../infra/sqlite-worker-state-context.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { executeOpenClawStateWorker } from "../../state/openclaw-state-worker-store.js";
import {
  createOutboundTestPlugin,
  createDirectOutboundTestAdapter,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { readCronRunHistoryPageForTests } from "../run-history.test-support.js";
import { decideFailureAlertTargets } from "../service/failure-alerts.js";
import { claimCronRecoveryReceipt } from "../service/run-recovery.test-support.js";
import { loadCronStore, saveCronStore } from "../store.js";
import { mutateCronExternalStateInWorker } from "./external-state.worker.js";
import { mutateCronJobsInWorker } from "./guarded-mutation.worker.js";
import { cronStoreKey } from "./key.js";
import { loadCronStoreFromDatabase } from "./load.kernel.js";
import { finalizeCronRunsInWorker } from "./run-finalization.worker.js";
import { queueJob, queueStore, requestForJob, scheduled } from "./run-queue.test-support.js";
import {
  cancelCronRequestsInWorker,
  drainCronQueueInWorker,
  requestCronRunsInWorker,
} from "./run-queue.worker.js";
import type { CronRuntimeWorkerOperations } from "./runtime-worker.types.js";

type Outcome =
  CronRuntimeWorkerOperations["cron.finalizeRuns"]["input"]["snapshot"]["outcomes"][number];
const notRequested = { status: "not-requested" } as const;
const finalize = (
  database: ReturnType<typeof openOpenClawStateDatabase>,
  storeKey: string,
  endedAt: number,
  outcome: Omit<Outcome, "jobId" | "startedAt" | "endedAt">,
) =>
  finalizeCronRunsInWorker(database, {
    storeKey,
    snapshot: {
      nowMs: endedAt,
      defaultAgentId: "main",
      outcomes: [
        { ...outcome, jobId: outcome.job.id, startedAt: outcome.runReceipt!.startedAtMs, endedAt },
      ],
    },
  });

function finalizeWithoutQueueRead(...args: Parameters<typeof finalize>) {
  const sql = observeHostDataSql();
  try {
    finalize(...args);
    expect(sql.queries.filter((query) => query.includes("delivery_queue_entries"))).toEqual([]);
  } finally {
    sql.restore();
  }
}

it("commits execution, delivery, and history once despite an owner edit and a duplicate terminal result", async () => {
  await withOpenClawTestState({ label: "cron-terminal-result" }, async (fixture) => {
    const now = Date.now();
    const storePath = fixture.statePath("cron", "jobs.json");
    const job = createDueIsolatedJob({ id: "completed", nowMs: now, nextRunAtMs: now });
    job.payload = { kind: "command", argv: ["echo", "synthetic"] };
    job.state.runningAtMs = now;
    await saveCronStore(storePath, { version: 1, jobs: [job] });
    const receipt = claimCronRecoveryReceipt(storePath, job, now, "main");
    job.state.runningReceiptId = receipt.receiptId;
    const edited = { ...job, name: "edited while running", agentId: "replacement-agent" };
    await saveCronStore(storePath, { version: 1, jobs: [edited] });
    const database = openOpenClawStateDatabase();
    const row = (sql: string, id: string) => database.db.prepare(sql).get(id);
    const finish = (status: "ok" | "error") =>
      withWorkerState({ environment: { OPENCLAW_STATE_DIR: fixture.stateDir } }, () =>
        finalize(database, cronStoreKey(storePath), now + 10, {
          job,
          runReceipt: {
            ...receipt,
            ownerPid: receipt.ownerPid + 1,
            ownerStartTime: null,
            configRevision: "old",
          },
          status,
          errorReason: undefined,
          completionStatus: status === "ok" ? "succeeded" : "failed",
          deliveryState: {
            status: "delivered",
            delivered: true,
            failureNotification: { status: "not-requested" },
          },
        }),
      );
    database.db.exec(`
      CREATE TEMP TRIGGER fail_cron_history BEFORE INSERT ON task_runs
      BEGIN SELECT RAISE(ABORT, 'synthetic history failure'); END
    `);
    expect(() => finish("ok")).toThrow("synthetic history failure");
    const receiptStatus = () =>
      row("SELECT status FROM cron_run_receipts WHERE receipt_id = ?", receipt.receiptId)?.status;
    expect({
      receipt: receiptStatus(),
      history: row("SELECT COUNT(*) AS count FROM task_runs WHERE source_id = ?", job.id)?.count,
      marker: (await loadCronStore(storePath)).jobs[0]?.state.runningReceiptId,
    }).toEqual({ receipt: "running", history: 0, marker: receipt.receiptId });
    database.db.exec("DROP TRIGGER fail_cron_history");
    expect(finish("ok").outcome.eventPlans).toHaveLength(1);
    expect(
      row(
        "SELECT agent_id, started_at_ms, error_text FROM cron_run_receipts WHERE receipt_id = ?",
        receipt.receiptId,
      ),
    ).toEqual({ agent_id: "main", started_at_ms: now, error_text: null });
    expect(finish("error").outcome.eventPlans).toHaveLength(0);
    expect((await loadCronStore(storePath)).jobs[0]).toMatchObject({
      name: edited.name,
      agentId: edited.agentId,
      state: { lastRunStatus: "ok", lastDelivered: true, lastDeliveryStatus: "delivered" },
    });
    expect(receiptStatus()).toBe("ok");
    expect(
      database.db.prepare("SELECT status, ended_at FROM task_runs WHERE source_id = ?").all(job.id),
    ).toEqual([{ status: "succeeded", ended_at: now + 10 }]);
    expect(
      readCronRunHistoryPageForTests({
        storeKey: cronStoreKey(storePath),
        jobId: job.id,
      }).entries,
    ).toMatchObject([{ runId: `cron:${job.id}:${now}:${receipt.receiptId}` }]);
  });
});

it.each([
  { gateway: "bundled plugin", origin: "bundled", workerLooksUp: false },
  { gateway: "installed plugin", origin: "global", workerLooksUp: true },
  { gateway: "no decision", origin: undefined, workerLooksUp: true },
] as const)(
  "resolves the failure alert in the worker after the Gateway prepared it with $gateway",
  async ({ origin, workerLooksUp }) => {
    await withOpenClawTestState({ label: "cron-gateway-alert-match" }, async (fixture) => {
      const startedAt = Date.now();
      const storePath = fixture.statePath("cron", "jobs.json");
      const job = createDueIsolatedJob({
        id: "alert-match",
        nowMs: startedAt,
        nextRunAtMs: startedAt,
      });
      job.schedule = { kind: "every", everyMs: 60_000, anchorMs: startedAt };
      job.delivery = { mode: "announce", channel: "whatsapp", to: "team" };
      job.failureAlert = { after: 1, channel: "whatsapp", to: "owner" };
      await saveCronStore(storePath, { version: 1, jobs: [job] });
      const receipt = claimCronRecoveryReceipt(storePath, job, startedAt, "main");
      setActivePluginRegistry(
        createTestRegistry([
          {
            pluginId: "whatsapp",
            source: "test",
            ...(origin ? { origin } : {}),
            plugin: createOutboundTestPlugin({
              id: "whatsapp",
              outbound: createDirectOutboundTestAdapter({ channel: "whatsapp" }),
              messaging: { normalizeTarget: (raw) => raw.trim() },
            }),
          },
        ]),
      );
      const failureAlertTargetMatches = origin
        ? decideFailureAlertTargets({ defaultAgentId: "main" }, [job])
        : undefined;
      resetPluginRuntimeStateForTest();
      const lookup = vi
        .spyOn(bundledChannels, "getBundledChannelPlugin")
        .mockReturnValue(undefined);
      try {
        const { outcome } = withWorkerState(
          { environment: { OPENCLAW_STATE_DIR: fixture.stateDir } },
          () =>
            finalizeCronRunsInWorker(openOpenClawStateDatabase(), {
              storeKey: cronStoreKey(storePath),
              snapshot: {
                nowMs: startedAt + 10,
                defaultAgentId: "main",
                failureAlertTargetMatches,
                outcomes: [
                  {
                    job,
                    jobId: job.id,
                    runReceipt: receipt,
                    startedAt,
                    endedAt: startedAt + 10,
                    status: "error",
                    error: "synthetic failure",
                    errorReason: undefined,
                    completionStatus: "failed",
                    deliveryState: {
                      status: "not-delivered",
                      failureNotification: { status: "not-requested" },
                    },
                  },
                ],
              },
            }),
        );
        expect(outcome.notifications).toMatchObject([
          { kind: "failure-alert", route: { channel: "whatsapp", to: "owner" } },
        ]);
        if (workerLooksUp) {
          expect(lookup).toHaveBeenCalledWith("whatsapp");
        } else {
          expect(lookup).not.toHaveBeenCalled();
        }
      } finally {
        lookup.mockRestore();
      }
    });
  },
);

it.each([undefined, "timeout"] as const)(
  "persists the prepared failure reason %s without provider inference",
  async (errorReason) => {
    await withOpenClawTestState({ label: "cron-prepared-reason" }, async (fixture) => {
      const startedAt = Date.now();
      const storeKey = fixture.statePath("cron", "jobs.json");
      const job = createDueIsolatedJob({
        id: "prepared",
        nowMs: startedAt,
        nextRunAtMs: startedAt,
      });
      job.schedule = { kind: "every", everyMs: 60_000, anchorMs: startedAt };
      await saveCronStore(storeKey, { version: 1, jobs: [job] });
      const receipt = claimCronRecoveryReceipt(storeKey, job, startedAt, "main");
      withWorkerState({ environment: { OPENCLAW_STATE_DIR: fixture.stateDir } }, () =>
        finalize(openOpenClawStateDatabase(), cronStoreKey(storeKey), startedAt + 10, {
          job,
          runReceipt: receipt,
          status: "error",
          error: "internal_error from provider",
          provider: "anthropic",
          errorReason,
          completionStatus: "failed",
          deliveryState: {
            status: "not-requested",
            failureNotification: { status: "not-requested" },
          },
        }),
      );
      expect((await loadCronStore(storeKey)).jobs[0]?.state.lastErrorReason).toBe(errorReason);
      const history = readCronRunHistoryPageForTests({
        storeKey: cronStoreKey(storeKey),
        jobId: job.id,
      });
      expect(history.entries).toHaveLength(1);
      expect(history.entries[0]?.errorReason).toBe(errorReason);
    });
  },
);

it.each(["cancel", "disable", "quiet check"] as const)(
  "coalesces deferred receipts without replay after %s",
  async (terminalAction) => {
    await withOpenClawTestState({ label: "cron-deferred-receipts" }, async (fixture) => {
      const now = 1_800_000_000_000;
      const storeKey = fixture.statePath("cron", "jobs.json");
      const original = queueJob("deferred", now, {
        schedule: { kind: "every", everyMs: 60_000, anchorMs: now },
        state: { nextRunAtMs: now, lastRunStatus: "ok", lastRunAtMs: now - 60_000 },
      });
      if (terminalAction === "quiet check") {
        original.trigger = { script: "return { fire: false }" };
        original.delivery = { mode: "announce", channel: "matrix", to: "!quiet:example" };
        original.state.lastDelivered = false;
        original.state.lastDeliveryStatus = "unknown";
      }
      await saveCronStore(storeKey, { version: 1, jobs: [original] });
      await closeOpenClawStateDatabaseAsync();
      const database = openOpenClawStateDatabase();
      withWorkerState({ environment: { OPENCLAW_STATE_DIR: fixture.stateDir } }, () => {
        const request = scheduled(storeKey, original, now);
        let attemptAt = now;
        const claim = () =>
          requestCronRunsInWorker(database, { storeKey, nowMs: attemptAt, requests: [request] });
        const current = () => loadCronStoreFromDatabase(database.db, storeKey).store.jobs[0]!;
        for (let index = 0; index < 2; index += 1) {
          expect(claim().accepted).toHaveLength(1);
          const run = drainCronQueueInWorker(database, {
            storeKey,
            nowMs: attemptAt,
            requests: [],
            maxConcurrentRuns: 1,
          }).launches[0]!;
          expect(run).toBeDefined();
          const result = finalize(database, storeKey, attemptAt, {
            job: run.job,
            runReceipt: run.runReceipt,
            status: "skipped",
            errorReason: undefined,
            completionStatus: "failed",
            deliveryState: {
              status: "not-requested",
              failureNotification: { status: "not-requested" },
            },
            admissionDeferred: true,
            executionStarted: false,
          });
          expect(result.outcome.eventPlans).toEqual([]);
          expect(current().state).toMatchObject(original.state);
          expect(current().state.runningAtMs).toBeUndefined();
          expect(
            database.db
              .prepare("SELECT COUNT(*) AS count FROM cron_run_receipts WHERE store_key = ?")
              .get(storeKey),
          ).toEqual({ count: 1 });
          expect(claim().accepted).toEqual([]);
          attemptAt = current().state.admissionDeferred!.retryAtMs;
        }
        expect(
          database.db
            .prepare("SELECT receipt_id FROM cron_run_receipts WHERE receipt_id = ?")
            .get(request.receiptId),
        ).toBeUndefined();
        expect(database.db.prepare("SELECT COUNT(*) AS count FROM task_runs").get()).toEqual({
          count: 0,
        });
        const retried = claim().accepted[0]!;
        expect(retried.runReceipt.receiptId).not.toBe(request.receiptId);
        if (terminalAction === "quiet check") {
          const [run] = drainCronQueueInWorker(database, {
            storeKey,
            nowMs: attemptAt,
            requests: [],
            maxConcurrentRuns: 1,
          }).launches;
          finalizeWithoutQueueRead(database, storeKey, attemptAt, {
            ...run!,
            status: "ok",
            errorReason: undefined,
            completionStatus: "succeeded",
            deliveryState: { status: "not-requested", failureNotification: notRequested },
            triggerEval: { fired: false, stateChanged: false },
          });
          expect(current().state.lastTriggerEvalAtMs).toBe(attemptAt);
          expect(current().state.admissionDeferred).toBeUndefined();
          return;
        }
        if (terminalAction === "cancel") {
          cancelCronRequestsInWorker(database, {
            storeKey,
            receiptIds: [retried.runReceipt.receiptId],
            nowMs: now + 2,
            reason: "synthetic cancellation",
          });
        } else {
          mutateCronJobsInWorker(database, {
            storeKey,
            jobMutation: {
              kind: "update",
              id: original.id,
              patch: { enabled: false },
              options: { captured: false },
            },
            snapshot: { nowMs: now + 2 },
          });
        }
        expect(
          database.db
            .prepare("SELECT status FROM cron_run_receipts WHERE receipt_id = ?")
            .get(retried.runReceipt.receiptId),
        ).toEqual({ status: "skipped" });
        expect(claim().rejected).toEqual([
          { jobId: original.id, receiptId: request.receiptId, reason: "already-requested" },
        ]);
        if (terminalAction === "cancel") {
          expect(current().state.nextRunAtMs).toBe(now + 120_000);
        }
        expect(current().state.queuedAtMs).toBeUndefined();
        expect(database.db.prepare("SELECT COUNT(*) AS count FROM task_runs").get()).toEqual({
          count: 1,
        });
      });
    });
  },
);

const now = 1_800_000_000_000;
const makeJob = (id: string, onExit = false) =>
  queueJob(id, now, {
    payload: { kind: "command", argv: ["echo", "synthetic"] },
    ...(onExit ? { schedule: { kind: "on-exit", command: "synthetic-watch" } as const } : {}),
  });

it.each([false, true])(
  "keeps authored job bytes and row ownership when requesting an exit event: %s",
  async (onExit) => {
    await withOpenClawTestState({ label: "cron-queue-authored-data" }, async (fixture) => {
      const storeKey = fixture.statePath("cron", "jobs.json");
      const job = makeJob("authored", onExit);
      const queue = await queueStore(storeKey, [job], now);
      await closeOpenClawStateDatabaseAsync();
      let db = openOpenClawStateDatabase().db;
      db.prepare(
        "UPDATE cron_jobs SET owner_agent_id = 'main', grant_definition_generation = 17, job_json = json_set(json_remove(job_json, '$.enabled'), '$.authoredNote', 'preserve me') WHERE store_key = ? AND job_id = ?",
      ).run(storeKey, job.id);
      const read = () =>
        db
          .prepare(
            "SELECT job_json, agent_id, owner_agent_id, sort_order, updated_at, grant_definition_revision, grant_definition_generation, grant_definition_updated_at FROM cron_jobs WHERE store_key = ? AND job_id = ?",
          )
          .get(storeKey, job.id);
      const before = read()!;
      await closeOpenClawStateDatabaseAsync();
      const context = captureOpenClawStateWorkerContext();
      await executeOpenClawStateWorker(context, { type: "cron.initializeRunReceipts", input: {} });
      const current = (await queue.read()).jobs[0]!;
      const result = await queue.request([requestForJob(storeKey, current, now)]);
      expect(result.rejected).toEqual([]);
      expect(result.accepted).toHaveLength(1);
      await closeOpenClawStateDatabaseAsync();
      db = openOpenClawStateDatabase().db;
      const after = read()!;
      expect({ ...after, job_json: undefined }).toEqual({ ...before, job_json: undefined });
      expect(onExit ? JSON.parse(String(after.job_json)) : after.job_json).toEqual(
        onExit ? { ...JSON.parse(String(before.job_json)), enabled: false } : before.job_json,
      );
      expect(result.accepted[0]?.job.state.queuedAtMs).toBe(now);
    });
  },
);

it("preserves a durable claim when its runtime queue marker is absent", async () => {
  await withOpenClawTestState({ label: "cron-queue-claim-conflict" }, async (fixture) => {
    const storeKey = fixture.statePath("cron", "jobs.json");
    const job = makeJob("claimed");
    const queue = await queueStore(storeKey, [job], now);
    const request = requestForJob(storeKey, job, now);
    const first = await queue.request([request]);
    expect(first.accepted).toHaveLength(1);
    await closeOpenClawStateDatabaseAsync();
    const db = openOpenClawStateDatabase().db;
    db.prepare("UPDATE cron_jobs SET state_json = ? WHERE store_key = ? AND job_id = ?").run(
      JSON.stringify(job.state),
      storeKey,
      job.id,
    );
    const before = db
      .prepare("SELECT * FROM cron_run_receipts WHERE receipt_id = ?")
      .get(request.receiptId);
    await closeOpenClawStateDatabaseAsync();
    const competing = { ...request, mode: "force" as const, receiptId: "cron:request:competing" };
    const retry = await queue.request([request, competing], now + 1);
    expect(retry.accepted).toEqual([]);
    expect(retry.rejected).toEqual([
      { jobId: job.id, receiptId: request.receiptId, reason: "already-requested" },
      { jobId: job.id, receiptId: competing.receiptId, reason: "already-running" },
    ]);
    await closeOpenClawStateDatabaseAsync();
    expect(
      openOpenClawStateDatabase()
        .db.prepare("SELECT * FROM cron_run_receipts WHERE store_key = ?")
        .all(storeKey),
    ).toEqual([before]);
  });
});

it("keeps requested occurrences and siblings intact when activation rolls back", async () => {
  await withOpenClawTestState({ label: "cron-queue-activation-rollback" }, async (fixture) => {
    const storeKey = fixture.statePath("cron", "jobs.json");
    const jobs = ["failing", "sibling"].map((id) => makeJob(id));
    const queue = await queueStore(storeKey, jobs, now);
    const context = captureOpenClawStateWorkerContext();
    await executeOpenClawStateWorker(context, { type: "cron.initializeRunReceipts", input: {} });
    const requests = jobs.map((job) => requestForJob(storeKey, job, now));
    expect((await queue.request(requests)).accepted).toHaveLength(2);
    await closeOpenClawStateDatabaseAsync();
    const database = openOpenClawStateDatabase();
    database.db.exec(`CREATE TRIGGER fail_queue_activation
      BEFORE UPDATE OF state_json ON cron_jobs
      WHEN NEW.job_id = 'failing' AND json_extract(NEW.state_json, '$.runningAtMs') IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'synthetic activation failure'); END;`);
    const drain = () =>
      withWorkerState(
        {
          environment: {
            ...fixture.env,
            OPENCLAW_STATE_DIR: fixture.stateDir,
            OPENCLAW_SUPERVISOR_MODE: undefined,
          },
        },
        () =>
          drainCronQueueInWorker(database, {
            storeKey,
            nowMs: now + 1,
            maxConcurrentRuns: 2,
            requests: [],
          }),
      );
    try {
      expect(drain).toThrow("synthetic activation failure");
      const loaded = loadCronStoreFromDatabase(database.db, storeKey);
      expect(
        loaded.store.jobs.map((job) => [job.id, job.state.queuedAtMs, job.state.runningAtMs]),
      ).toEqual([
        ["failing", now, undefined],
        ["sibling", now, undefined],
      ]);
    } finally {
      database.db.exec("DROP TRIGGER fail_queue_activation");
    }
    expect(drain().launches.map((entry) => entry.runReceipt.receiptId)).toEqual(
      requests.map((request) => request.receiptId),
    );
  });
});

function measureDrain(...[database, input]: Parameters<typeof drainCronQueueInWorker>) {
  const reads = trackSqliteStatementExecutions(
    requireNativeSqliteDatabase(database.db),
    ["jobs"],
    (sql) => (/^select\b/i.test(sql) && sql.includes('"cron_jobs"') ? "jobs" : null),
  );
  try {
    const result = drainCronQueueInWorker(database, input);
    return { ...result, jobRows: reads.rowCounts.jobs };
  } finally {
    reads.restore();
  }
}

it("preserves capacity and cancellation contexts when draining receipts", async () => {
  await withOpenClawTestState({ label: "cron-drain-receipt-reads" }, async (fixture) => {
    const storeKey = fixture.statePath("cron", "local.json");
    const foreignStoreKey = fixture.statePath("cron", "foreign.json");
    const jobs = ["blocker", "z-first", "a-second", "cancelled", "omitted"].map((id) =>
      queueJob(id, now, { state: { nextRunAtMs: now, lastError: "previous run failed" } }),
    );
    const foreignJob = queueJob("foreign-cancelled", now);
    await saveCronStore(storeKey, { version: 1, jobs });
    await saveCronStore(foreignStoreKey, { version: 1, jobs: [foreignJob] });
    await closeOpenClawStateDatabaseAsync();
    const database = openOpenClawStateDatabase();
    withWorkerState({ environment: { OPENCLAW_STATE_DIR: fixture.stateDir } }, () => {
      const requests = jobs.map((job) => scheduled(storeKey, job, now));
      const [blocker, first, second, cancelled, omitted] = requests;
      const foreign = scheduled(foreignStoreKey, foreignJob, now);
      const request = (key: string, entries: typeof requests) =>
        requestCronRunsInWorker(database, { storeKey: key, nowMs: now, requests: entries });
      const drain = (contexts: typeof requests, maxConcurrentRuns: number, nowMs = now + 3) =>
        measureDrain(database, { storeKey, nowMs, requests: contexts, maxConcurrentRuns });
      request(storeKey, [blocker!]);
      expect(drain([], 1, now + 1).launches.map(({ job }) => job.id)).toEqual(["blocker"]);
      expect(request(storeKey, [second!, cancelled!, omitted!, first!, first!]).rejected).toEqual([
        { jobId: first!.jobId, receiptId: first!.receiptId, reason: "already-requested" },
      ]);
      expect(request(storeKey, [first!]).rejected).toEqual([
        { jobId: first!.jobId, receiptId: first!.receiptId, reason: "already-requested" },
      ]);
      request(foreignStoreKey, [foreign]);
      for (const [key, entries] of [
        [storeKey, [cancelled!, omitted!]],
        [foreignStoreKey, [foreign]],
      ] as const) {
        expect(
          cancelCronRequestsInWorker(database, {
            storeKey: key,
            receiptIds: entries.map(({ receiptId }) => receiptId),
            nowMs: now + 2,
            reason: "",
          }).skipped,
        ).toHaveLength(entries.length);
      }
      const withoutContexts = drain([], 2);
      const withContexts = drain([cancelled!, foreign], 3);
      expect(withoutContexts.jobRows).toBe(3);
      expect(withContexts.jobRows).toBe(4);
      expect(withoutContexts.launches.map(({ job }) => job.id)).toEqual(["z-first"]);
      expect(withoutContexts.launches[0]?.job.state.lastError).toBe("previous run failed");
      expect(withContexts.launches.map(({ job }) => job.id)).toEqual(["a-second"]);
      expect(withoutContexts.skipped).toEqual([]);
      expect(
        withContexts.skipped.map(({ job, runReceipt, error }) => [
          job?.id,
          runReceipt.receiptId,
          error,
        ]),
      ).toEqual([["cancelled", cancelled!.receiptId, ""]]);
    });
  });
});

const quiet = { script: "return { fire: false }" };

it("counts receiptless checks without reloading queued jobs or reading idle jobs", async () => {
  await withOpenClawTestState({ label: "cron-drain-other-checks" }, async (fixture) => {
    const storeKey = fixture.statePath("cron", "jobs.json");
    const checks = ["a", "b", "c"].map((id) =>
      queueJob(id, now, {
        trigger: quiet,
        state: { runningAtMs: now, runningReceiptId: id, conditionCheckReceiptId: id },
      }),
    );
    const next = queueJob("next", now, { trigger: quiet });
    const jobs = [...checks, next, queueJob("idle", now)];
    await saveCronStore(storeKey, { version: 1, jobs });
    await closeOpenClawStateDatabaseAsync();
    const database = openOpenClawStateDatabase();
    withWorkerState({ environment: { OPENCLAW_STATE_DIR: fixture.stateDir } }, () => {
      const requests = [scheduled(storeKey, next, now)];
      expect(
        requestCronRunsInWorker(database, { storeKey, nowMs: now, requests }).accepted,
      ).toHaveLength(1);
      const result = measureDrain(database, {
        storeKey,
        nowMs: now + 1,
        requests: [],
        maxConcurrentRuns: 1,
      });
      expect(result.launches).toEqual([]);
      expect(result.jobRows).toBe(checks.length + 1);
      const saved = loadCronStoreFromDatabase(database.db, storeKey).store.jobs;
      expect(saved.find((job) => job.id === next.id)?.state.queuedAtMs).toBe(now);
    });
  });
});

it("keeps checks beyond three queued in due order, off the run slots", async () => {
  await withOpenClawTestState({ label: "cron-condition-checks" }, async (fixture) => {
    const storeKey = fixture.statePath("cron", "jobs.json");
    const watch = (id: string, dueAtMs: number) =>
      queueJob(id, now, { trigger: quiet, state: { nextRunAtMs: dueAtMs } });
    const jobs = [
      ...["long-a", "long-b", "long-c"].map((id) => queueJob(id, now)),
      watch("late", now),
      ...["w1", "w2", "w3"].map((id) => watch(id, now - 1_000)),
      watch("early", now - 500),
    ];
    const queue = await queueStore(storeKey, jobs, now);
    await queue.request(jobs.map((job) => scheduled(storeKey, job, job.state.nextRunAtMs!)));
    const launch = async () => (await queue.drain([], 3)).launches.map(({ job }) => job.id);
    const first = await queue.drain([], 3);
    expect(first.launches.map(({ job }) => job.id)).toEqual([
      "w1",
      "w2",
      "w3",
      "long-a",
      "long-b",
      "long-c",
    ]);
    expect(await launch()).toEqual([]);
    const fired = first.launches[1]!.runReceipt;
    const fire = () =>
      executeOpenClawStateWorker(captureOpenClawStateWorkerContext(), {
        type: "cron.reconcileRunSlot",
        input: { storeKey, jobId: fired.jobId, receiptId: fired.receiptId },
      });
    expect(await fire()).toMatchObject({
      runSlot: false,
      job: { state: { runSlotWaitReceiptId: fired.receiptId } },
    });
    expect(await launch()).toEqual(["early"]);
    await queue.drain([], 4);
    expect(await fire()).toMatchObject({ runSlot: true });
    await queue.recover();
    const late = (await queue.read()).jobs.find((job) => job.id === "late")!;
    expect(late.state).toMatchObject({ nextRunAtMs: now, queuedAtMs: now });
    expect(late.state.lastError).toBeUndefined();
  });
});

it("gives freed run slots to fired conditions and queued runs in due order", async () => {
  await withOpenClawTestState({ label: "cron-run-slot-order" }, async (fixture) => {
    const storeKey = fixture.statePath("cron", "jobs.json");
    const jobs = [
      ...["long-a", "long-b"].map((id) =>
        queueJob(id, now, { state: { nextRunAtMs: now - 2_000 } }),
      ),
      queueJob("older", now, { state: { nextRunAtMs: now - 1_000 } }),
      queueJob("watch", now, { trigger: quiet, state: { nextRunAtMs: now - 500 } }),
      queueJob("newer", now, { state: { nextRunAtMs: now } }),
    ];
    const queue = await queueStore(storeKey, jobs, now);
    await queue.request(jobs.map((job) => scheduled(storeKey, job, job.state.nextRunAtMs!)));
    const launch = async (runSlots: number) =>
      (await queue.drain([], runSlots)).launches.map(({ job }) => job.id);
    expect(await launch(2)).toEqual(["long-a", "long-b", "watch"]);
    const watch = (await queue.read()).jobs.find((job) => job.id === "watch")!;
    const fire = () =>
      executeOpenClawStateWorker(captureOpenClawStateWorkerContext(), {
        type: "cron.reconcileRunSlot",
        input: { storeKey, jobId: watch.id, receiptId: watch.state.runningReceiptId! },
      });
    expect(await fire()).toMatchObject({ runSlot: false });
    expect(await launch(3)).toEqual(["older"]);
    expect(await fire()).toMatchObject({ runSlot: false });
    expect(await launch(4)).toEqual([]);
    expect(await fire()).toMatchObject({ runSlot: true });
    expect(await launch(5)).toEqual(["newer"]);
  });
});

it("keeps a review offer across runs and drops only the offer when the definition changes", async () => {
  await withOpenClawTestState({ label: "cron-review" }, async (fixture) => {
    const start = Date.now();
    const storePath = fixture.statePath("cron", "jobs.json");
    const job = createDueIsolatedJob({ id: "disk", nowMs: start, nextRunAtMs: start });
    job.schedule = { kind: "every", everyMs: 60_000, anchorMs: start };
    job.payload = { kind: "agentTurn", message: "Check disk usage and say so above 85%." };
    job.agentId = "main";
    await saveCronStore(storePath, { version: 1, jobs: [job] });
    const database = openOpenClawStateDatabase();
    const inWorker = <T>(work: () => T) =>
      withWorkerState({ environment: { OPENCLAW_STATE_DIR: fixture.stateDir } }, work);
    const offer = { kind: "prompt" as const, message: "Check disk usage.", reason: "Shorter." };
    inWorker(() =>
      mutateCronExternalStateInWorker(database, {
        storeKey: cronStoreKey(storePath),
        jobId: job.id,
        change: {
          kind: "review",
          review: { reviewedAtMs: start, configRevision: resolveCronJobConfigRevision(job), offer },
        },
        snapshot: { nowMs: start },
      }),
    );
    const review = async () => (await loadCronStore(storePath)).jobs[0]?.state.review;
    expect(await review()).toMatchObject({ reviewedAtMs: start, offer });
    inWorker(() =>
      finalizeCronRunsInWorker(database, {
        storeKey: cronStoreKey(storePath),
        snapshot: {
          nowMs: start + 60_010,
          defaultAgentId: "main",
          outcomes: [
            {
              job,
              jobId: job.id,
              startedAt: start + 60_000,
              endedAt: start + 60_010,
              status: "ok",
              errorReason: undefined,
              completionStatus: "succeeded",
              deliveryState: { status: "not-requested", failureNotification: notRequested },
            },
          ],
        },
      }),
    );
    expect(await review()).toMatchObject({ offer });
    inWorker(() =>
      mutateCronJobsInWorker(database, {
        storeKey: cronStoreKey(storePath),
        jobMutation: {
          kind: "update",
          id: job.id,
          patch: { payload: { kind: "agentTurn", message: "Check disk usage hourly." } },
          options: { captured: false },
        },
        snapshot: { nowMs: start + 120_000 },
      }),
    );
    expect(await review()).toEqual({
      reviewedAtMs: start,
      configRevision: resolveCronJobConfigRevision(job),
    });
  });
});

it("does not read announcement receipts for an admitted none run after a delivery edit", async () => {
  await withOpenClawTestState({ label: "cron-admitted-no-announcement" }, async (fixture) => {
    const startedAt = Date.now();
    const storePath = fixture.statePath("cron", "jobs.json");
    const job = createDueIsolatedJob({
      id: "no-announcement",
      nowMs: startedAt,
      nextRunAtMs: startedAt,
    });
    job.delivery = { mode: "none" };
    job.state.runningAtMs = startedAt;
    await saveCronStore(storePath, { version: 1, jobs: [job] });
    const receipt = claimCronRecoveryReceipt(storePath, job, startedAt, "main");
    job.state.runningReceiptId = receipt.receiptId;
    await saveCronStore(storePath, {
      version: 1,
      jobs: [{ ...job, delivery: { mode: "announce", channel: "matrix", to: "!new:example" } }],
    });
    const database = openOpenClawStateDatabase();
    withWorkerState({ environment: { OPENCLAW_STATE_DIR: fixture.stateDir } }, () => {
      finalizeWithoutQueueRead(database, cronStoreKey(storePath), startedAt + 10, {
        job,
        runReceipt: receipt,
        status: "ok",
        errorReason: undefined,
        completionStatus: "succeeded",
        deliveryState: {
          status: "not-requested",
          failureNotification: notRequested,
        },
      });
    });
    expect((await loadCronStore(storePath)).jobs[0]?.state.lastRunStatus).toBe("ok");
  });
});
