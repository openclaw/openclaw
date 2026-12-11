import { expect, it } from "vitest";
import { createDueIsolatedJob } from "../../../test/helpers/cron/service-regression-fixtures.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { runWithSqliteWorkerStateContext as withWorkerState } from "../../infra/sqlite-worker-state-context.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { executeOpenClawStateWorker } from "../../state/openclaw-state-worker-store.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { readCronRunHistoryPageForTests } from "../run-history.test-support.js";
import { scriptEvidenceDefinition } from "../script-offer.js";
import { claimCronRecoveryReceipt } from "../service/run-recovery.test-support.js";
import { loadCronStore, saveCronStore } from "../store.js";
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
        // Each retry replaces its unstarted receipt while preserving the pending slot.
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
          // A check that runs and finds nothing ends the waiting episode it recovered from.
          const [run] = drainCronQueueInWorker(database, {
            storeKey,
            nowMs: attemptAt,
            requests: [],
            maxConcurrentRuns: 1,
          }).launches;
          const sql = observeHostDataSql();
          try {
            finalize(database, storeKey, attemptAt, {
              ...run!,
              status: "ok",
              errorReason: undefined,
              completionStatus: "succeeded",
              deliveryState: { status: "not-requested", failureNotification: notRequested },
              triggerEval: { fired: false, stateChanged: false },
            });
            expect(sql.queries.filter((query) => query.includes("delivery_queue_entries"))).toEqual(
              [],
            );
          } finally {
            sql.restore();
          }
          expect(current().state.lastTriggerEvalAtMs).toBe(attemptAt);
          expect(current().state.admissionDeferred).toBeUndefined();
          return;
        }
        // The final decision is authoritative even after a backward clock adjustment.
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
    // An offline fixture repair loses the marker but must not release the durable claim.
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
    // Install the fault after admission on the connection this storage operation owns.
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
        drainCronQueueInWorker(database, {
          storeKey,
          nowMs,
          requests: contexts,
          maxConcurrentRuns,
        });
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
      expect(withoutContexts.launches.map(({ job }) => job.id)).toEqual(["z-first"]);
      expect(withoutContexts.launches[0]?.job.state.lastError).toBe("previous run failed");
      expect(withContexts.launches.map(({ job }) => job.id)).toEqual(["a-second"]);
      expect(withoutContexts.skipped).toEqual([]);
      expect(
        withContexts.skipped.map(({ runReceipt, error }) => [runReceipt.receiptId, error]),
      ).toEqual([[cancelled!.receiptId, ""]]);
    });
  });
});

const quiet = { script: "return { fire: false }" };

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
    // The long runs take every run slot; three checks start anyway, and early and late wait.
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
    // A fired condition waits for a run slot, and frees its check for the earliest waiter; it
    // takes the next slot that opens.
    expect(await fire()).toMatchObject({
      runSlot: false,
      job: { state: { runSlotWaitReceiptId: fired.receiptId } },
    });
    expect(await launch()).toEqual(["early"]);
    await queue.drain([], 4);
    expect(await fire()).toMatchObject({ runSlot: true });
    // The check still waiting was never started, so a restart keeps its occurrence.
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
    // The first free slot goes to the run due before the condition fired, not to the condition.
    expect(await launch(3)).toEqual(["older"]);
    expect(await fire()).toMatchObject({ runSlot: false });
    // The next goes to the fired condition, ahead of the run due after it.
    expect(await launch(4)).toEqual([]);
    expect(await fire()).toMatchObject({ runSlot: true });
    expect(await launch(5)).toEqual(["newer"]);
  });
});

it("records a script offer once held-out runs agree, drops it while the script could not run, keeps it while paused, and clears it when a parent is bound", async () => {
  await withOpenClawTestState({ label: "cron-script-offer" }, async (fixture) => {
    const start = Date.now();
    const storePath = fixture.statePath("cron", "jobs.json");
    const job = createDueIsolatedJob({ id: "disk", nowMs: start, nextRunAtMs: start });
    const message = "Run `cat disk.txt`. If usage is at or above 85, say so.";
    job.schedule = { kind: "every", everyMs: 60_000, anchorMs: start };
    job.payload = { kind: "agentTurn", message };
    const parentSessionKey = "agent:main:telegram:direct:owner";
    job.sessionKey = parentSessionKey;
    await saveCronStore(storePath, { version: 1, jobs: [job] });
    const database = openOpenClawStateDatabase();
    const run = (index: number, value: number, hostExecutionDisabled?: boolean) =>
      withWorkerState({ environment: { OPENCLAW_STATE_DIR: fixture.stateDir } }, () =>
        finalizeCronRunsInWorker(database, {
          storeKey: cronStoreKey(storePath),
          snapshot: {
            nowMs: start + index * 60_000 + 10,
            defaultAgentId: "main",
            hostExecutionDisabled,
            outcomes: [
              {
                job,
                jobId: job.id,
                startedAt: start + index * 60_000,
                endedAt: start + index * 60_000 + 10,
                status: "ok",
                errorReason: undefined,
                completionStatus: "succeeded",
                ...(value >= 85 ? { summary: `Disk usage is ${value}%.` } : {}),
                usage: { total_tokens: 15_000 },
                deliveryState: { status: "not-requested", failureNotification: notRequested },
                scriptEvidence: {
                  definition: scriptEvidenceDefinition({ message }),
                  reading: { args: { command: "cat disk.txt" }, value },
                },
              },
            ],
          },
        }),
      );
    const offer = async () => (await loadCronStore(storePath)).jobs[0]?.state.scriptOffer;
    for (const [index, value] of [62, 91, 70, 88, 55].entries()) {
      run(index, value);
    }
    expect(await offer()).toBeUndefined();
    run(5, 93);
    expect(await offer()).toEqual({ tokensPerRun: 15_000 });
    run(6, 67, true);
    expect(await offer()).toBeUndefined();
    run(7, 64);
    expect(await offer()).toEqual({ tokensPerRun: 15_000 });
    const update = (patch: object, options: object = {}) =>
      withWorkerState({ environment: { OPENCLAW_STATE_DIR: fixture.stateDir } }, () =>
        mutateCronJobsInWorker(database, {
          storeKey: cronStoreKey(storePath),
          jobMutation: {
            kind: "update",
            id: job.id,
            patch,
            options: { captured: false, ...options },
          },
          snapshot: { nowMs: start + 9 * 60_000 },
        }),
      );
    update({ enabled: false });
    expect(await offer()).toEqual({ tokensPerRun: 15_000 });
    update(
      {},
      {
        bindSourceConversation: {
          sessionKey: parentSessionKey,
          sessionId: "parent-session",
          lifecycleRevision: "parent-revision",
        },
      },
    );
    expect(await offer()).toBeUndefined();
  });
});

it.each(["not-requested", "delivered"] as const)(
  "does not read announcement receipts for an admitted none run ending %s after a delivery edit",
  async (status) => {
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
        const sql = observeHostDataSql();
        try {
          finalize(database, cronStoreKey(storePath), startedAt + 10, {
            job,
            runReceipt: receipt,
            status: "ok",
            errorReason: undefined,
            completionStatus: "succeeded",
            deliveryState: {
              status,
              delivered: status === "delivered",
              failureNotification: notRequested,
            },
          });
          expect(sql.queries.filter((query) => query.includes("delivery_queue_entries"))).toEqual(
            [],
          );
        } finally {
          sql.restore();
        }
      });
      expect((await loadCronStore(storePath)).jobs[0]?.state.lastRunStatus).toBe("ok");
    });
  },
);
