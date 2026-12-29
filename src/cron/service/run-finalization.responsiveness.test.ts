import { setImmediate as nextTurn } from "node:timers/promises";
import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import {
  createCronRegressionState,
  createDueIsolatedJob,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { StateDatabaseAccessError } from "../../infra/gateway-state-owner-errors.js";
import type { SqliteWorkerRequest } from "../../infra/sqlite-worker-contract.js";
import { wrapSqliteWorkerError } from "../../infra/sqlite-worker-error.js";
import { withExistingOpenClawStateDatabaseReadOnly } from "../../state/openclaw-state-db-readonly.js";
import * as workerStore from "../../state/openclaw-state-worker-store.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { holdStateDatabaseWriteTransaction } from "../../test-utils/state-database-contention.js";
import { readCronRunHistoryPageForTests } from "../run-history.test-support.js";
import { loadCronStore, saveCronStore } from "../store.js";
import { stop } from "./ops-lifecycle.js";
import { list } from "./ops-read.js";
import { run } from "./ops-run.js";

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

it("services Gateway events and settles the original run after writer contention", async () => {
  await withOpenClawTestState({ label: "cron-finalization-contention" }, async (fixture) => {
    const now = Date.now();
    const storePath = fixture.statePath("cron", "jobs.json");
    const job = createDueIsolatedJob({
      id: "contended-finalization",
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
      stop(state);
      await state.op;
    }
  });
});

it.each([
  {
    failure: "an uncertain disk-full reply",
    error: wrapSqliteWorkerError(
      "SQLite worker transaction outcome is unknown",
      "outcome-unknown",
      Object.assign(new Error("database or disk is full"), { errcode: 13 }),
    ),
  },
  {
    failure: "a worker memory failure before dispatch",
    error: wrapSqliteWorkerError(
      "SQLite worker stopped before its result was received",
      "unavailable",
      Object.assign(new Error("Worker terminated due to reaching memory limit"), {
        code: "ERR_WORKER_OUT_OF_MEMORY",
      }),
    ),
  },
  {
    failure: "a transient owner read failure",
    error: new StateDatabaseAccessError("State ownership could not be verified", {
      cause: Object.assign(new Error("Too many open files in system"), { code: "ENFILE" }),
    }),
  },
])("settles the original run after $failure", async ({ error }) => {
  await withOpenClawTestState({ label: "cron-finalization-retry" }, async (fixture) => {
    let now = Date.now();
    const storePath = fixture.statePath("cron", "jobs.json");
    const job = createDueIsolatedJob({
      id: "retry-finalization",
      nowMs: now - 2000,
      nextRunAtMs: now - 1000,
    });
    job.schedule = { kind: "every", everyMs: 60_000, anchorMs: now };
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
    const execute = workerStore.executeOpenClawStateWorker;
    let observed = 0;
    const mutation = vi
      .spyOn(workerStore, "executeOpenClawStateWorker")
      .mockImplementation((context, command) => {
        if (command.type === "cron.finalizeRuns" && ++observed === 1) {
          return Promise.reject(error);
        }
        return execute(context, command);
      });
    try {
      const runId = "original";
      expect(await run(state, job.id, "due", { runId })).toMatchObject({ ok: true, ran: true });
      expect(
        withExistingOpenClawStateDatabaseReadOnly(({ db }) =>
          db.prepare("SELECT status FROM cron_run_receipts WHERE job_id = ?").all(job.id),
        ),
      ).toEqual([{ status: "ok" }]);
      const history = readCronRunHistoryPageForTests({
        storeKey: state.deps.storeKey,
        jobId: job.id,
      });
      expect(history.entries).toMatchObject([{ runId, status: "ok" }]);
      const stored = (await loadCronStore(storePath)).jobs[0]!;
      expect(stored.state.runningAtMs).toBeUndefined();
      now += 60_000;
      expect(stored.state.nextRunAtMs).toBe(now);
      expect(await run(state, job.id, "due")).toMatchObject({ ok: true, ran: true });
      expect(runner).toHaveBeenCalledTimes(2);
    } finally {
      mutation.mockRestore();
      stop(state);
      await state.op;
    }
  });
});

it("fails finalization once when the storage worker runs out of memory during the save", async () => {
  await withOpenClawTestState({ label: "cron-finalization-worker-memory" }, async (fixture) => {
    const now = Date.now();
    const storePath = fixture.statePath("cron", "jobs.json");
    const job = createDueIsolatedJob({
      id: "worker-memory-finalization",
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
    const execute = workerStore.executeOpenClawStateWorker;
    const error = wrapSqliteWorkerError(
      "SQLite worker stopped before its result was received",
      "outcome-unknown",
      Object.assign(new Error("Worker terminated due to reaching memory limit"), {
        code: "ERR_WORKER_OUT_OF_MEMORY",
      }),
    );
    let attempts = 0;
    const mutation = vi
      .spyOn(workerStore, "executeOpenClawStateWorker")
      .mockImplementation((context, command) => {
        if (command.type === "cron.finalizeRuns") {
          attempts += 1;
          return Promise.reject(error);
        }
        return execute(context, command);
      });
    try {
      await expect(run(state, job.id, "due")).rejects.toBe(error);
      expect(attempts).toBe(1);
    } finally {
      mutation.mockRestore();
      stop(state);
      await state.op;
    }
  });
});
