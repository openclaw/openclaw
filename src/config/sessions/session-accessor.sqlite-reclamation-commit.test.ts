import fs from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { afterEach, expect, test, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  runOpenClawAgentWorkerWrite,
  runOpenClawAgentWriteAdmission,
} from "../../state/openclaw-agent-write-admission.js";
import {
  createSqliteReclamationCommitGate,
  revokeSqliteReclamationCommit,
  withSqliteReclamationAuthorization,
  waitForSqliteReclamationCommit,
} from "./session-accessor.sqlite-reclamation-commit.js";
import { runSqliteMutationWorkerRequest } from "./session-accessor.sqlite-worker-request.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type CommitOptions = {
  holdAfterApproval?: boolean;
  failWait?: boolean;
  expireBeforeDecision?: boolean;
  outcome?: "rollback" | "exit-before-commit";
};
function createCommitFixture(options: CommitOptions = {}) {
  const directory = fs.realpathSync(tempDirs.make("openclaw-reclamation-commit-"));
  const databasePath = path.join(directory, "proof.sqlite");
  const database = openNodeSqliteDatabase(databasePath);
  database.exec(
    "PRAGMA journal_mode=WAL; CREATE TABLE proof(value INTEGER); INSERT INTO proof VALUES (1)",
  );
  const gate = createSqliteReclamationCommitGate();
  const progress = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const register = `import { register } from ${JSON.stringify(import.meta.resolve("tsx/esm/api"))}; register();`;
  const worker = new Worker(
    new URL("./session-accessor.sqlite-reclamation-commit.test-support.ts", import.meta.url),
    {
      workerData: { databasePath, gate, progress: progress.buffer, ...options },
      execArgv: ["--import", `data:text/javascript,${encodeURIComponent(register)}`],
    },
  );
  const exited = new Promise<[number]>((resolve) => {
    worker.once("exit", (code) => resolve([code]));
  });
  const accepted = createDeferredCore();
  const release = () => {
    Atomics.store(progress, 0, 2);
    Atomics.notify(progress, 0);
  };
  const databaseOptions = { agentId: "main", path: databasePath };
  let pending: Promise<boolean> | undefined;
  let gateStateBeforeDecision: number | undefined;
  return {
    database,
    gate,
    accepted: accepted.promise,
    exited,
    release,
    gateStateBeforeDecision: () => gateStateBeforeDecision,
    value: () => database.prepare("SELECT value FROM proof").get()?.value,
    nextWrite: (run: () => void) => runOpenClawAgentWriteAdmission(databaseOptions, run),
    run(assertCurrent: () => void = () => {}) {
      pending = withSqliteReclamationAuthorization(gate, database, assertCurrent, (authorize) =>
        runSqliteMutationWorkerRequest<boolean>({
          transport: { kind: "dedicated", channel: worker },
          operationId: 1,
          completion: "exit",
          dispatch: () => worker.postMessage("start", []),
          onCommitRequest: () => {
            if (options.expireBeforeDecision) {
              Atomics.store(new BigInt64Array(gate, 8, 1), 0, process.hrtime.bigint() - 1n);
            }
            if (options.failWait) {
              Atomics.wait(progress, 0, 0, 5_000);
            }
            gateStateBeforeDecision = Atomics.load(new Int32Array(gate), 0);
            try {
              authorize();
            } finally {
              if (options.failWait) {
                release();
              }
            }
            accepted.resolve();
          },
          withWriteAdmission: async (run) => {
            await runOpenClawAgentWorkerWrite(databaseOptions, run);
          },
        }),
      );
      return pending;
    },
    async [Symbol.asyncDispose]() {
      release();
      await exited;
      database.close();
      await pending?.catch(() => {});
    },
  };
}

test("serves queued work during an accepted commit while retaining writer admission", async () => {
  await using fixture = createCommitFixture({ holdAfterApproval: true });
  let settled = false;
  const operation = fixture.run().finally(() => {
    settled = true;
  });
  const writes: number[] = [];
  await fixture.accepted;
  const queued = [1, 2].map((value) => fixture.nextWrite(() => writes.push(value)));
  await setImmediate();
  expect.soft({ settled, value: fixture.value(), writes }).toEqual({
    settled: false,
    value: 1,
    writes: [],
  });
  revokeSqliteReclamationCommit(fixture.gate);
  fixture.release();
  await expect(operation).resolves.toBe(true);
  await Promise.all(queued);
  expect({ value: fixture.value(), writes }).toEqual({ value: 2, writes: [1, 2] });
});

test.each([
  { outcome: "rollback" as const, value: 1, exitCode: 0 },
  { outcome: "exit-before-commit" as const, value: 1, exitCode: 7 },
])(
  "joins native settlement before releasing admission ($outcome)",
  async ({ outcome, value, exitCode }) => {
    await using fixture = createCommitFixture({ outcome });
    const operation = fixture.run();
    if (exitCode) {
      await expect(operation).rejects.toThrow(`exited with code ${exitCode}`);
    } else {
      await expect(operation).resolves.toBe(true);
    }
    expect(await fixture.exited).toEqual([exitCode]);
    await fixture.nextWrite(() => {
      fixture.database.exec("BEGIN IMMEDIATE; ROLLBACK");
      expect(fixture.value()).toBe(value);
    });
  },
);

test.each(["authority", "revocation"])(
  "rolls back when %s refuses the pending commit",
  async (refusal) => {
    await using fixture = createCommitFixture();
    await expect(
      fixture.run(() => {
        if (refusal === "authority") {
          throw new Error("retired owner");
        }
        revokeSqliteReclamationCommit(fixture.gate);
      }),
    ).rejects.toThrow(refusal === "authority" ? "retired owner" : "checkpoint expired");
    expect(fixture.value()).toBe(1);
  },
);

test("preserves the worker wait failure when the owner handles an abandoned commit", async () => {
  await using fixture = createCommitFixture({ failWait: true });
  await expect(fixture.run()).rejects.toThrow("injected commit wait failure");
  expect(fixture.gateStateBeforeDecision()).toBe(2);
  expect(fixture.value()).toBe(1);
});

test("refuses an expired commit while the worker gate is still REQUESTED", async () => {
  await using fixture = createCommitFixture({ expireBeforeDecision: true });
  await expect(fixture.run()).rejects.toThrow("checkpoint expired");
  expect(fixture.gateStateBeforeDecision()).toBe(5);
  expect(fixture.value()).toBe(1);
  await fixture.nextWrite(() => {
    fixture.database.exec("BEGIN IMMEDIATE; UPDATE proof SET value = 3; COMMIT");
  });
  expect(fixture.value()).toBe(3);
});

test("bounds a commit decision by one five-second shared monotonic deadline", () => {
  const gate = createSqliteReclamationCommitGate();
  const before = process.hrtime.bigint();
  const wait = vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
  try {
    expect(() => waitForSqliteReclamationCommit(gate, () => {})).toThrow("not authorized");
    const deadline = Atomics.load(new BigInt64Array(gate, 8, 1), 0);
    expect(deadline).toBeGreaterThan(before);
    expect(deadline - process.hrtime.bigint()).toBeLessThanOrEqual(5_000_000_000n);
    expect(wait.mock.calls[0]?.[3]).toBeGreaterThan(0);
    expect(wait.mock.calls[0]?.[3]).toBeLessThanOrEqual(5_000);
  } finally {
    wait.mockRestore();
  }
});

test.each(["request", "wait"])(
  "withdraws a pending commit if the worker's %s throws",
  async (step) => {
    const gate = createSqliteReclamationCommitGate();
    const failure = new Error("worker stopped waiting");
    const fail = () => {
      throw failure;
    };
    const wait = vi.spyOn(Atomics, "wait").mockImplementationOnce(fail);
    try {
      await withSqliteReclamationAuthorization(
        gate,
        "proof.sqlite",
        () => {},
        async (authorize) => {
          const request = step === "request" ? fail : () => {};
          expect(() => waitForSqliteReclamationCommit(gate, request)).toThrow(failure);
          expect(wait).toHaveBeenCalledTimes(step === "request" ? 0 : 1);
          expect(authorize).toThrow("checkpoint expired");
        },
      );
    } finally {
      wait.mockRestore();
    }
  },
);
