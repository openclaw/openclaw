import { setImmediate as nextTurn } from "node:timers/promises";
import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import {
  createCronRegressionState,
  createDueIsolatedJob,
  setupCronRegressionFixtures,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import type { SqliteWorkerRequest } from "../../infra/sqlite-worker-contract.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-error.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import * as workerStore from "../../state/openclaw-state-worker-store.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { holdStateDatabaseWriteTransaction } from "../../test-utils/state-database-contention.js";
import { markCronJobActive } from "../active-jobs.js";
import { readCronRunRecordsForTests } from "../run-history.test-support.js";
import { loadCronStore, saveCronStore } from "../store.js";
import {
  claimCronRunReceiptInDatabaseForTest,
  prepareCronRunReceiptClaim,
} from "../store/run-receipt-store.test-support.js";
import { handOver, stop } from "./ops-lifecycle.js";
import { list } from "./ops-read.js";
import { run } from "./ops-run.js";
import { recoverCronRuns } from "./run-recovery.js";
import { authorCronRunCompletion } from "./timer-job-runner.js";
import { finalizeCompletedCronRunOutcomes } from "./timer-outcome-finalization.js";

async function whileContended<T>(
  databasePath: string,
  type: string,
  action: () => Promise<T>,
): Promise<T> {
  const holder = holdStateDatabaseWriteTransaction(databasePath);
  const posted = createDeferred();
  let pending: Promise<T> | undefined;
  let settled = false;
  // oxlint-disable-next-line typescript/unbound-method -- Preserve the real Worker receiver.
  const nativePost = Worker.prototype.postMessage;
  const post = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
    this: Worker,
    request: SqliteWorkerRequest,
    transferList,
  ) {
    const command: unknown = request.type === "execute" ? deserialize(request.input) : undefined;
    nativePost.call(this, request, transferList);
    if (isRecord(command) && command.type === type) {
      posted.resolve();
    }
  });
  try {
    await holder.ready;
    pending = action();
    const markSettled = () => {
      settled = true;
    };
    void pending.then(markSettled, markSettled);
    await awaitGateBeforeSettlement(posted.promise, pending, `${type} completed without dispatch`);
    await nextTurn();
    expect(Atomics.load(holder.released, 0)).toBe(0);
    expect(settled).toBe(false);
    holder.release();
    return await pending;
  } finally {
    holder.release();
    await holder.joined;
    await pending?.catch(() => undefined);
    post.mockRestore();
  }
}

function createSqliteFullError(): Error {
  return Object.assign(new Error("database or disk is full"), {
    code: "ERR_SQLITE_ERROR",
    errcode: 13,
    errstr: "database or disk is full",
  });
}

function createSqliteIoerrShmsizeError(): Error {
  return Object.assign(new Error("disk I/O error"), {
    code: "ERR_SQLITE_ERROR",
    errcode: 4874,
    errstr: "disk I/O error",
  });
}

function createUncertainDiskFullError(): Error {
  const cause = createSqliteFullError();
  return Object.assign(
    new SqliteWorkerError(
      `SQLite worker stopped before its result was received: ${cause.message}`,
      "outcome-unknown",
    ),
    { cause },
  );
}

function createUnavailableDiskFullError(): Error {
  const cause = createSqliteFullError();
  return Object.assign(new SqliteWorkerError(cause.message, "unavailable"), { cause });
}

const fixtures = setupCronRegressionFixtures({ prefix: "cron-finalization-responsiveness-" });
let fixtureSeq = 0;

async function withSharedFinalizationFixture(
  label: string,
  runCase: (ctx: {
    now: number;
    storePath: string;
    job: ReturnType<typeof createDueIsolatedJob>;
    runner: ReturnType<typeof vi.fn<() => Promise<{ status: "ok" }>>>;
    state: ReturnType<typeof createCronRegressionState>;
  }) => Promise<void>,
) {
  const { storePath } = fixtures.makeStorePath();
  const now = Date.now();
  const job = createDueIsolatedJob({
    id: `${label}-${++fixtureSeq}`,
    nowMs: now - 2000,
    nextRunAtMs: now - 1000,
  });
  job.schedule = { kind: "every", everyMs: 60_000, anchorMs: now - 1000 };
  job.payload = { kind: "command", argv: ["echo", "synthetic"] };
  const runner = vi.fn(async () => ({ status: "ok" as const }));
  const state = createCronRegressionState({
    storePath,
    nowMs: () => now,
    defaultAgentId: "main",
    isAgentAvailable: () => true,
    runCommandJob: runner,
    runIsolatedAgentJob: runner,
  });
  state.schedulerStarted = true;
  await saveCronStore(storePath, { version: 1, jobs: [job] });
  await list(state);
  try {
    await runCase({ now, storePath, job, runner, state });
  } finally {
    stop(state);
    await state.op;
  }
}

async function withFinalizationFixture(
  label: string,
  runCase: (ctx: {
    now: number;
    storePath: string;
    job: ReturnType<typeof createDueIsolatedJob>;
    runner: ReturnType<typeof vi.fn<() => Promise<{ status: "ok" }>>>;
    state: ReturnType<typeof createCronRegressionState>;
  }) => Promise<void>,
) {
  await withOpenClawTestState({ label }, async (fixture) => {
    const now = Date.now();
    const storePath = fixture.statePath("cron", "jobs.json");
    const job = createDueIsolatedJob({
      id: label,
      nowMs: now - 2000,
      nextRunAtMs: now - 1000,
    });
    job.payload = { kind: "command", argv: ["echo", "synthetic"] };
    const runner = vi.fn(async () => ({ status: "ok" as const }));
    const state = createCronRegressionState({
      storePath,
      nowMs: () => now,
      defaultAgentId: "main",
      isAgentAvailable: () => true,
      runCommandJob: runner,
      runIsolatedAgentJob: runner,
    });
    await saveCronStore(storePath, { version: 1, jobs: [job] });
    await list(state);
    try {
      await runCase({ now, storePath, job, runner, state });
    } finally {
      stop(state);
      await state.op;
    }
  });
}

it("services Gateway events and settles the original run after writer contention", async () => {
  await withFinalizationFixture(
    "contended-finalization",
    async ({ storePath, job, runner, state }) => {
      const execute = workerStore.executeOpenClawStateWorker;
      let observed = 0;
      const mutation = vi
        .spyOn(workerStore, "executeOpenClawStateWorker")
        .mockImplementation((context, command) => {
          if (command.type !== "cron.finalizeRuns") {
            return execute(context, command);
          }
          observed += 1;
          if (observed === 1) {
            return Promise.reject(Object.assign(new Error("database is locked"), { errcode: 5 }));
          }
          return whileContended(context.admission.databasePath, "cron.finalizeRuns", () =>
            execute(context, command),
          );
        });
      try {
        expect(await run(state, job.id, "force")).toMatchObject({ ok: true, ran: true });
        expect(observed).toBe(2);
        expect(runner).toHaveBeenCalledOnce();
        const persisted = (await loadCronStore(storePath)).jobs[0];
        expect(persisted?.state.lastRunStatus).toBe("ok");
        expect(persisted?.state.runningAtMs).toBeUndefined();
      } finally {
        mutation.mockRestore();
      }
    },
  );
});

it.each([
  [
    "uncertain SQLITE_FULL followed by WAL SHMSIZE exhaustion",
    () => [createUncertainDiskFullError(), createSqliteIoerrShmsizeError()],
  ],
  ["direct SQLITE_FULL rollback", () => [createSqliteFullError()]],
  ["unavailable worker after SQLITE_FULL", () => [createUnavailableDiskFullError()]],
] as const)(
  "settles the original run once and admits later runs after %s",
  async (_label, createFailures) => {
    await withSharedFinalizationFixture(
      "disk-full-uncommitted",
      async ({ storePath, job, runner, state }) => {
        const failures = createFailures();
        const execute = workerStore.executeOpenClawStateWorker;
        let observed = 0;
        const mutation = vi
          .spyOn(workerStore, "executeOpenClawStateWorker")
          .mockImplementation((context, command) => {
            if (command.type !== "cron.finalizeRuns") {
              return execute(context, command);
            }
            observed += 1;
            const injected = failures[observed - 1];
            if (injected) {
              return Promise.reject(injected);
            }
            return execute(context, command);
          });
        try {
          expect(await run(state, job.id, "force")).toMatchObject({ ok: true, ran: true });
          expect(observed).toBe(failures.length + 1);
          expect(runner).toHaveBeenCalledOnce();
          const persisted = (await loadCronStore(storePath)).jobs[0];
          expect(persisted?.state.lastRunStatus).toBe("ok");
          expect(persisted?.state.runningAtMs).toBeUndefined();
          const visible = (await list(state))[0];
          expect(visible?.state.lastRunStatus).toBe("ok");
          expect(visible?.state.runningAtMs).toBeUndefined();
          expect(readCronRunRecordsForTests(job.id)).toHaveLength(1);

          expect(await run(state, job.id, "force")).toMatchObject({ ok: true, ran: true });
          expect(observed).toBe(failures.length + 2);
          expect(runner).toHaveBeenCalledTimes(2);
          expect(readCronRunRecordsForTests(job.id)).toHaveLength(2);
        } finally {
          mutation.mockRestore();
        }
      },
    );
  },
);

it("reconciles a committed-with-lost-reply disk-full outcome without duplicating history or execution", async () => {
  await withSharedFinalizationFixture(
    "disk-full-committed-lost-reply",
    async ({ storePath, job, runner, state }) => {
      const execute = workerStore.executeOpenClawStateWorker;
      let observed = 0;
      const mutation = vi
        .spyOn(workerStore, "executeOpenClawStateWorker")
        .mockImplementation(async (context, command) => {
          if (command.type !== "cron.finalizeRuns") {
            return execute(context, command);
          }
          observed += 1;
          if (observed === 1) {
            await execute(context, command);
            throw createUncertainDiskFullError();
          }
          return execute(context, command);
        });
      try {
        expect(await run(state, job.id, "force")).toMatchObject({ ok: true, ran: true });
        expect(observed).toBe(2);
        expect(runner).toHaveBeenCalledOnce();
        expect(readCronRunRecordsForTests(job.id)).toHaveLength(1);
        const persisted = (await loadCronStore(storePath)).jobs[0];
        expect(persisted?.state.lastRunStatus).toBe("ok");
        expect(persisted?.state.runningAtMs).toBeUndefined();
        const visible = (await list(state))[0];
        expect(visible?.state.lastRunStatus).toBe("ok");
        expect(visible?.state.runningAtMs).toBeUndefined();

        expect(await run(state, job.id, "force")).toMatchObject({ ok: true, ran: true });
        expect(observed).toBe(3);
        expect(runner).toHaveBeenCalledTimes(2);
        expect(readCronRunRecordsForTests(job.id)).toHaveLength(2);
      } finally {
        mutation.mockRestore();
      }
    },
  );
});

it.each([false, true])(
  "retries late execution receipt settlement after uncertain disk-full failure (primaryCommitted=%s)",
  async (primaryCommitted) => {
    await withSharedFinalizationFixture(
      "disk-full-receipt-settlement",
      async ({ now, storePath, job, state }) => {
        job.state.runningAtMs = now;
        await saveCronStore(storePath, { version: 1, jobs: [job] });
        const prepared = prepareCronRunReceiptClaim({
          storePath,
          job,
          agentId: "main",
          startedAtMs: now,
        });
        const runReceipt = runOpenClawStateWriteTransaction(({ db }) =>
          claimCronRunReceiptInDatabaseForTest({ database: db, prepared }),
        );
        const executionSettlement = createDeferred();
        const execute = workerStore.executeOpenClawStateWorker;
        let primaryAttempts = 0;
        let receiptOnlyAttempts = 0;
        const mutation = vi
          .spyOn(workerStore, "executeOpenClawStateWorker")
          .mockImplementation(async (context, command) => {
            if (command.type !== "cron.finalizeRuns") {
              return execute(context, command);
            }
            const input: unknown = command.input;
            const receiptOnly =
              isRecord(input) && isRecord(input.snapshot) && input.snapshot.receiptOnly === true;
            if (receiptOnly) {
              receiptOnlyAttempts += 1;
              if (receiptOnlyAttempts === 1) {
                throw createUncertainDiskFullError();
              }
              return execute(context, command);
            }
            primaryAttempts += 1;
            if (primaryAttempts === 1) {
              if (primaryCommitted) {
                await execute(context, command);
              }
              throw createUncertainDiskFullError();
            }
            return execute(context, command);
          });
        let settlementPromise: Promise<void> | undefined;
        try {
          await finalizeCompletedCronRunOutcomes(
            state,
            [
              authorCronRunCompletion(job, {
                jobId: job.id,
                job,
                startedAt: now,
                endedAt: now + 10,
                runReceipt,
                runReceiptContext: captureOpenClawStateWorkerContext(),
                activeJobMarker: markCronJobActive(job.id),
                executionSettlement: executionSettlement.promise,
                status: "error",
                error: "command timed out",
              }),
            ],
            {
              onReceiptSettlement: (settlement) => {
                settlementPromise = settlement;
              },
            },
          );
          expect(primaryAttempts).toBe(2);
          expect(settlementPromise).toBeDefined();
          expect(readCronRunRecordsForTests(job.id)).toHaveLength(1);
          const visible = (await list(state))[0];
          expect(visible?.state.runningAtMs).toBeUndefined();
          expect(
            openOpenClawStateDatabase()
              .db.prepare("SELECT status FROM cron_run_receipts WHERE receipt_id = ?")
              .get(runReceipt.receiptId),
          ).toEqual({ status: "running" });

          executionSettlement.resolve();
          await settlementPromise;
          expect(receiptOnlyAttempts).toBe(2);
          expect(
            openOpenClawStateDatabase()
              .db.prepare("SELECT status FROM cron_run_receipts WHERE receipt_id = ?")
              .get(runReceipt.receiptId),
          ).toEqual({ status: "error" });
        } finally {
          mutation.mockRestore();
        }
      },
    );
  },
);

it("aborts disk-full finalization backoff promptly on shutdown and lets startup recovery settle", async () => {
  await withSharedFinalizationFixture(
    "disk-full-shutdown",
    async ({ storePath, job, runner, state }) => {
      const execute = workerStore.executeOpenClawStateWorker;
      const secondAttemptRejected = createDeferred();
      let observed = 0;
      const mutation = vi
        .spyOn(workerStore, "executeOpenClawStateWorker")
        .mockImplementation((context, command) => {
          if (command.type !== "cron.finalizeRuns") {
            return execute(context, command);
          }
          observed += 1;
          if (observed === 2) {
            secondAttemptRejected.resolve();
          }
          return Promise.reject(createUncertainDiskFullError());
        });
      try {
        const pending = run(state, job.id, "force");
        void pending.catch(() => undefined);
        await awaitGateBeforeSettlement(
          secondAttemptRejected.promise,
          pending,
          "disk-full finalization exited before second retry attempt",
        );
        const stopStartedAt = performance.now();
        stop(state);
        await expect(pending).rejects.toThrow("database or disk is full");
        expect(performance.now() - stopStartedAt).toBeLessThan(250);
        expect(observed).toBe(2);
        expect(runner).toHaveBeenCalledOnce();
      } finally {
        mutation.mockRestore();
      }

      const persistedBeforeRecovery = (await loadCronStore(storePath)).jobs[0];
      expect(persistedBeforeRecovery?.state.runningAtMs).toBeTypeOf("number");
      await recoverCronRuns(state);
      const persistedAfterRecovery = (await loadCronStore(storePath)).jobs[0];
      expect(persistedAfterRecovery?.state.runningAtMs).toBeUndefined();
    },
  );
});

it("keeps retrying disk-full finalization across reload handover until storage recovers", async () => {
  await withSharedFinalizationFixture(
    "disk-full-handover",
    async ({ storePath, job, runner, state }) => {
      const execute = workerStore.executeOpenClawStateWorker;
      const firstFailed = createDeferred();
      let observed = 0;
      const mutation = vi
        .spyOn(workerStore, "executeOpenClawStateWorker")
        .mockImplementation((context, command) => {
          if (command.type !== "cron.finalizeRuns") {
            return execute(context, command);
          }
          observed += 1;
          if (observed === 1) {
            firstFailed.resolve();
            return Promise.reject(createUncertainDiskFullError());
          }
          return execute(context, command);
        });
      try {
        const pending = run(state, job.id, "force");
        await firstFailed.promise;
        handOver(state);
        expect(await pending).toMatchObject({ ok: true, ran: true });
        expect(observed).toBe(2);
        expect(runner).toHaveBeenCalledOnce();
        const persisted = (await loadCronStore(storePath)).jobs[0];
        expect(persisted?.state.lastRunStatus).toBe("ok");
        expect(persisted?.state.runningAtMs).toBeUndefined();
        expect(readCronRunRecordsForTests(job.id)).toHaveLength(1);
      } finally {
        mutation.mockRestore();
      }
    },
  );
});

it.each([
  [
    "uncertain worker outcome without disk-full cause",
    () => new SqliteWorkerError("lost finalization reply", "outcome-unknown"),
  ],
  [
    "SQLITE_CORRUPT",
    () => Object.assign(new Error("database disk image is malformed"), { errcode: 11 }),
  ],
  [
    "SQLITE_READONLY",
    () => Object.assign(new Error("attempt to write a readonly database"), { errcode: 8 }),
  ],
  ["non-SHMSIZE SQLITE_IOERR", () => Object.assign(new Error("disk I/O error"), { errcode: 266 })],
] as const)("does not retry %s during cron finalization", async (_label, buildError) => {
  await withSharedFinalizationFixture(
    "disk-full-non-retryable",
    async ({ storePath, job, runner, state }) => {
      const execute = workerStore.executeOpenClawStateWorker;
      let observed = 0;
      const mutation = vi
        .spyOn(workerStore, "executeOpenClawStateWorker")
        .mockImplementation((context, command) => {
          if (command.type !== "cron.finalizeRuns") {
            return execute(context, command);
          }
          observed += 1;
          return Promise.reject(buildError());
        });
      try {
        await expect(run(state, job.id, "force")).rejects.toThrow();
        expect(observed).toBe(1);
        expect(runner).toHaveBeenCalledOnce();
        const persisted = (await loadCronStore(storePath)).jobs[0];
        expect(persisted?.state.runningAtMs).toBeTypeOf("number");
        expect(readCronRunRecordsForTests(job.id)).toHaveLength(0);
      } finally {
        mutation.mockRestore();
      }
    },
  );
});

it("does not retry an uncertain disk-full failure when an outcome has no receipt fence", async () => {
  await withSharedFinalizationFixture("disk-full-no-receipt", async ({ now, job, state }) => {
    const execute = workerStore.executeOpenClawStateWorker;
    let observed = 0;
    const mutation = vi
      .spyOn(workerStore, "executeOpenClawStateWorker")
      .mockImplementation((context, command) => {
        if (command.type !== "cron.finalizeRuns") {
          return execute(context, command);
        }
        observed += 1;
        return Promise.reject(createUncertainDiskFullError());
      });
    try {
      await expect(
        finalizeCompletedCronRunOutcomes(state, [
          authorCronRunCompletion(job, {
            jobId: job.id,
            job,
            startedAt: now,
            endedAt: now + 10,
            activeJobMarker: markCronJobActive(job.id),
            status: "ok",
          }),
        ]),
      ).rejects.toThrow("database or disk is full");
      expect(observed).toBe(1);
    } finally {
      mutation.mockRestore();
    }
  });
});
