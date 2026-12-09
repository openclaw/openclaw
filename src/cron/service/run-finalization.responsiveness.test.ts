import { once } from "node:events";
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
import {
  StateDatabaseAccessError,
  StateDatabaseAdmissionPendingError,
  StateDatabaseMaintenanceScopeError,
  StateDatabaseOfflineMaintenanceError,
} from "../../infra/gateway-state-owner-errors.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import type { SqliteWorkerRequest } from "../../infra/sqlite-worker-contract.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-error.js";
import { captureRetainedNativeWorkerSource } from "../../infra/worker-native-lifecycle.js";
import * as workerStore from "../../state/openclaw-state-worker-store.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { holdStateDatabaseWriteTransaction } from "../../test-utils/state-database-contention.js";
import { readCronRunRecordsForTests } from "../run-history.test-support.js";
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

function createTransientVerificationError(databasePath: string, code = "ENFILE") {
  return new StateDatabaseAccessError(
    `OpenClaw state ownership at ${databasePath} could not be verified; restart the Gateway.`,
    { cause: Object.assign(new Error(`file table overflow (${code})`), { code }) },
  );
}

async function withFinalizationFixture(
  label: string,
  runCase: (ctx: {
    storePath: string;
    jobId: string;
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
      await runCase({ storePath, jobId: job.id, runner, state });
    } finally {
      stop(state);
      await state.op;
    }
  });
}

it("services Gateway events and settles the original run after writer contention", async () => {
  await withFinalizationFixture(
    "cron-finalization-contention",
    async ({ storePath, jobId, runner, state }) => {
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
        expect(await run(state, jobId, "force")).toMatchObject({ ok: true, ran: true });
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

it("settles the original run once and admits later runs after transient ownership verification failure", async () => {
  await withFinalizationFixture(
    "cron-finalization-owner-verification",
    async ({ storePath, jobId, runner, state }) => {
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
            return Promise.reject(createTransientVerificationError(context.admission.databasePath));
          }
          return execute(context, command);
        });
      try {
        expect(await run(state, jobId, "force")).toMatchObject({ ok: true, ran: true });
        expect(observed).toBe(2);
        expect(runner).toHaveBeenCalledOnce();
        const persisted = (await loadCronStore(storePath)).jobs[0];
        expect(persisted?.state.lastRunStatus).toBe("ok");
        expect(persisted?.state.runningAtMs).toBeUndefined();
        expect(readCronRunRecordsForTests(jobId)).toHaveLength(1);

        expect(await run(state, jobId, "force")).toMatchObject({ ok: true, ran: true });
        expect(observed).toBe(3);
        expect(runner).toHaveBeenCalledTimes(2);
        expect(readCronRunRecordsForTests(jobId)).toHaveLength(2);
      } finally {
        mutation.mockRestore();
      }
    },
  );
});

it("refuses to write or retry when ownership is lost to another live process before retry", async () => {
  await withFinalizationFixture(
    "cron-finalization-foreign-owner",
    async ({ storePath, jobId, runner, state }) => {
      const execute = workerStore.executeOpenClawStateWorker;
      const source = captureRetainedNativeWorkerSource({ runtimeGeneration: undefined });
      let foreignOwner: Awaited<ReturnType<typeof source.captureIndependentResource>> | undefined;
      let observed = 0;
      const mutation = vi
        .spyOn(workerStore, "executeOpenClawStateWorker")
        .mockImplementation(async (context, command) => {
          if (command.type !== "cron.finalizeRuns") {
            return execute(context, command);
          }
          observed += 1;
          if (observed === 1) {
            foreignOwner = await source.captureIndependentResource(
              resolveRuntimeWorkerUrl({
                currentModuleUrl: import.meta.url,
                sourceWorkerName: "../../state/openclaw-state-read-maintenance.test-support",
                distWorkerPath: "state/openclaw-state-read-maintenance.test-support.js",
              }),
              { databasePath: context.admission.databasePath, kind: "offline" },
            );
            const holder = once(foreignOwner.port, "message");
            foreignOwner.port.postMessage("pid", []);
            const [pid] = await holder;
            expect(pid).not.toBe(process.pid);
            throw createTransientVerificationError(context.admission.databasePath);
          }
          return execute(context, command);
        });
      try {
        await expect(run(state, jobId, "force")).rejects.toThrow(
          StateDatabaseOfflineMaintenanceError,
        );
        expect(observed).toBe(2);
        expect(runner).toHaveBeenCalledOnce();
      } finally {
        mutation.mockRestore();
        await foreignOwner?.close();
      }
      const persisted = (await loadCronStore(storePath)).jobs[0];
      expect(persisted?.state.runningAtMs).toBeTypeOf("number");
      expect(persisted?.state.lastRunStatus).toBeUndefined();
      expect(readCronRunRecordsForTests(jobId)).toHaveLength(0);
    },
  );
});

it.each([
  [
    "uncertain worker outcome",
    () => new SqliteWorkerError("lost finalization reply", "outcome-unknown"),
  ],
  [
    "state access error without transient cause",
    (databasePath: string) =>
      new StateDatabaseAccessError(
        `OpenClaw state ownership at ${databasePath} could not be verified; restart the Gateway.`,
      ),
  ],
  [
    "state access error with permanent filesystem cause",
    (databasePath: string) => createTransientVerificationError(databasePath, "EACCES"),
  ],
  [
    "maintenance scope error",
    (databasePath: string) => new StateDatabaseMaintenanceScopeError(databasePath),
  ],
  [
    "competing schema admission refusal",
    (databasePath: string) =>
      new StateDatabaseAdmissionPendingError(databasePath, "schema lock held"),
  ],
] as const)("does not retry %s during cron finalization", async (_label, buildError) => {
  await withFinalizationFixture(
    "cron-finalization-non-retryable",
    async ({ storePath, jobId, runner, state }) => {
      const execute = workerStore.executeOpenClawStateWorker;
      let observed = 0;
      const mutation = vi
        .spyOn(workerStore, "executeOpenClawStateWorker")
        .mockImplementation((context, command) => {
          if (command.type !== "cron.finalizeRuns") {
            return execute(context, command);
          }
          observed += 1;
          return Promise.reject(buildError(context.admission.databasePath));
        });
      try {
        await expect(run(state, jobId, "force")).rejects.toThrow();
        expect(observed).toBe(1);
        expect(runner).toHaveBeenCalledOnce();
        const persisted = (await loadCronStore(storePath)).jobs[0];
        expect(persisted?.state.runningAtMs).toBeTypeOf("number");
        expect(persisted?.state.lastRunStatus).toBeUndefined();
        expect(readCronRunRecordsForTests(jobId)).toHaveLength(0);
      } finally {
        mutation.mockRestore();
      }
    },
  );
});
