import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { MessagePort, Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFixtureLifetime } from "../../test/helpers/fixture-lifetime.js";
import {
  openFixtureReceiptChannel,
  type FixtureReceiptChannel,
} from "../../test/helpers/fixture-receipts.js";
import { withinTest } from "../../test/helpers/promise.js";
import { useSqliteWorkerFault } from "../../test/helpers/sqlite-worker-fault.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  closeSessionTranscriptReconcileWorkerPool,
  runSessionTranscriptReconcileOperation,
} from "../config/sessions/session-transcript-reconcile-pool.js";
import { resolveStateDir } from "../config/state-dir.js";
import {
  getResourceProfile,
  initializeGatewayResourceProfile,
} from "../infra/gateway-resource-profile.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { claimsSharedHostSlot } from "../infra/shared-worker-host.js";
import { sharedHostSqliteKeys } from "../infra/shared-worker-host.types.js";
import { readSqliteCleanCloseSeal } from "../infra/sqlite-clean-close-seal.js";
import { readSqliteDatabaseCleanClose } from "../infra/sqlite-database-admission.js";
import { throwSqliteLifecycleErrors } from "../infra/sqlite-lifecycle-errors.js";
import { readDatabasePathIdentitySync } from "../infra/sqlite-worker-identity.js";
import * as admission from "../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../infra/sqlite-worker-owner-probe.test-support.js";
import { openSqliteWorkerStore } from "../infra/sqlite-worker-store.js";
import type { FixtureOperations } from "../infra/sqlite-worker-store.test-support.js";
import {
  beginGatewayShutdownCleanup,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import {
  describeSpawnTransports,
  isAlive,
} from "../process/supervisor/adapters/child.service-lifecycle.test-support.js";
import { runWithProcessCleanupBudget } from "../process/supervisor/cleanup-budget.js";
import { createProcessSupervisor } from "../process/supervisor/supervisor.js";
import { createDeferredCore } from "../shared/deferred.js";
import { requireNativeSqliteDatabase } from "../test-utils/native-sqlite.js";
import { killPidIfAlive } from "../test-utils/process-tree.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { TRANSCRIPT_PLANNER_LEASE_PREFIX } from "./openclaw-agent-db-contract.js";
import { closeOpenClawAgentDatabasesAsync } from "./openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabaseReadOnly } from "./openclaw-agent-db-readonly.js";
import { revokeAgentDatabaseResources } from "./openclaw-agent-db-resources.js";
import { withOpenClawAgentDatabaseWrite } from "./openclaw-agent-db-write.js";
import {
  openOpenClawAgentDatabase as openDatabase,
  closeOpenClawAgentDatabasesForTest,
} from "./openclaw-agent-db.js";
import type { OpenClawAgentDatabaseExecution } from "./openclaw-agent-execution-contract.js";
import { captureOpenClawAgentDatabaseExecution as captureExecution } from "./openclaw-agent-execution.js";
import {
  openOpenClawAgentSqliteWorkerStore as openWorkerStore,
  openOpenClawAgentSqliteWorkerStoreV2 as openWorkerStoreV2,
  type OpenClawAgentSqliteWorkerStore,
  type OpenClawAgentSqliteWorkerStoreV2,
} from "./openclaw-agent-worker-store.js";
import { agentWorkerStoreFixtureEntrypoint } from "./openclaw-agent-worker-store.runtime.test-support.js";
import type {
  AgentWorkerFixtureOperations as AgentOperations,
  bindSqliteWorkerBackend,
} from "./openclaw-agent-worker-store.test-support.js";
import { waitForFixtureEntry } from "./openclaw-agent-worker-store.wait.test-support.js";
import { runOpenClawAgentWorkerWrite as runWorkerWrite } from "./openclaw-agent-write-admission.js";
import { retainOpenClawStateDatabaseForIdle } from "./openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { createStateReadPool } from "./openclaw-state-read-pool.js";

const allow = () => undefined;
const append = (value: string, input: Omit<AgentOperations["append"]["input"], "value"> = {}) => ({
  type: "append" as const,
  input: { value, ...input },
});
const workerModule = (input?: Parameters<typeof bindSqliteWorkerBackend>[0]) => ({
  moduleUrl: resolveRuntimeWorkerUrl(agentWorkerStoreFixtureEntrypoint),
  input,
});
function liveAuthority(message: string) {
  const controller = new AbortController();
  return {
    revoke: () => controller.abort(new Error(message)),
    assertCurrent: () => controller.signal.throwIfAborted(),
  };
}
const expectValues = (db: { prepare(sql: string): { all(): unknown } }, values: string[]) =>
  expect(db.prepare("SELECT value FROM worker_proof ORDER BY rowid").all()).toEqual(
    values.map((value) => ({ value })),
  );

const leaseReader =
  (shared: ReturnType<typeof openOpenClawStateDatabase>, columns = "lease_id") =>
  (pathname = options.path) =>
    shared.db
      .prepare(`SELECT ${columns} FROM agent_database_leases WHERE path = ? ORDER BY lease_id`)
      .all(pathname);

async function openWorker(
  source: Parameters<typeof openWorkerStore>[1],
  input?: Parameters<typeof bindSqliteWorkerBackend>[0],
) {
  const worker = await openWorkerStore<AgentOperations>(options, source, workerModule(input));
  workers.add(worker);
  return worker;
}

const leaseCleanupFault = useSqliteWorkerFault([
  {
    name: "refuse_worker_lease_cleanup",
    match: /^delete from agent_database_leases\b/u,
    sql: `CREATE TEMP TRIGGER refuse_worker_lease_cleanup
      BEFORE DELETE ON main.agent_database_leases
      BEGIN SELECT RAISE(ABORT, 'controlled worker lease cleanup failure'); END;`,
  },
]);

// Vitest can enter teardown while a timed-out body is still closing its native owners.
const fixture = createFixtureLifetime();
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await fixture.cleanup();
    await fixture.verifyCleanup(async () => {
      await Promise.all([...workers].map((worker) => worker.close()));
      workers.clear();
      await Promise.all([...executions].map((execution) => execution.release()));
      executions.clear();
      vi.restoreAllMocks();
      await closeOpenClawAgentDatabasesAsync(root);
      closeOpenClawAgentDatabasesForTest();
    });
    await fixture.cleanup();
    cleanup();
  }),
);
const workers = new Set<OpenClawAgentSqliteWorkerStore<AgentOperations>>();
const executions = new Set<OpenClawAgentDatabaseExecution>();
let sourceMode: "borrowed" | "captured" = "borrowed";
let receipts: FixtureReceiptChannel;
beforeAll(async () => {
  receipts = await openFixtureReceiptChannel();
});
afterAll(async () => {
  await fixture.cleanup();
  await receipts.close();
});
let root: string;
let options: { agentId: string; path: string };
beforeEach(() => {
  root = fs.realpathSync(tempDirs.make("agent-worker-publication-"));
  options = { agentId: "main", path: path.join(root, "agent.sqlite") };
});
async function setup(input?: Parameters<typeof bindSqliteWorkerBackend>[0]) {
  const db = requireNativeSqliteDatabase(openDatabase(options).db);
  db.exec("CREATE TABLE worker_proof (value TEXT NOT NULL)");
  const execution = sourceMode === "captured" ? captureExecution(options) : undefined;
  if (execution) {
    executions.add(execution);
  }
  const worker = await openWorker(execution ? { execution } : db, {
    ...input,
    receiptBroadcastName: receipts.broadcastName,
  });
  return { db, worker };
}

it("leaves agent worker checkpoints to maintenance instead of foreground commits", async () => {
  const { worker } = await setup();
  expect(await worker.execute({ type: "inspect", input: "wal_autocheckpoint" }, allow)).toBe(0);
});

it.each([false, true])(
  "reuses retained publications across reopen and releases shutdown leases (%s)",
  async (retainGeneration) => {
    const { db, worker } = await setup();
    const execution = retainGeneration ? captureExecution(options) : undefined;
    if (execution) {
      executions.add(execution);
    }
    const shared = openOpenClawStateDatabase();
    const releaseState = retainOpenClawStateDatabaseForIdle(shared);
    const readLeases = leaseReader(shared);
    const hostLeases = readLeases();
    let following = worker;
    try {
      const firstThread = await worker.run(async (scope) => {
        const thread = await scope.execute(append("first"));
        markGatewayRestartDraining();
        return thread;
      }, allow);
      const retainedLeases = readLeases();
      const secondThread = await worker.execute(append("second"), allow);
      expect(secondThread).toBe(firstThread);
      expect(retainedLeases).toHaveLength(hostLeases.length + 1);
      expect(readLeases()).toEqual(retainedLeases);
      if (retainGeneration) {
        await worker.close();
      }
      following = retainGeneration ? await openWorker(db) : worker;
      expect(await following.run((scope) => scope.execute(append("third")), allow)).toBe(
        firstThread,
      );
      expect(readLeases()).toEqual(retainedLeases);
      beginGatewayShutdownCleanup();
      const cleanupThread = await following.execute(append("cleanup"), allow);
      expect(cleanupThread).toBe(firstThread);
      expect(readLeases()).toEqual(retainGeneration ? retainedLeases : hostLeases);
      expectValues(db, ["first", "second", "third", "cleanup"]);
      await following.close();
      await execution?.release();
      await closeOpenClawAgentDatabasesAsync();
      await vi.waitFor(() => expect(db.isOpen).toBe(false));
      expect(readLeases()).toEqual([]);
      expect(readSqliteDatabaseCleanClose(options.path)).toBe(true);
    } finally {
      await following.close();
      await worker.close();
      await execution?.release();
      if (execution) {
        executions.delete(execution);
      }
      resetGatewayWorkAdmission();
      releaseState();
    }
  },
);

describe("pooled agent publication owner (captured source)", () => {
  beforeEach(() => {
    sourceMode = "captured";
  });
  it("settles an accepted native write while the idle host handles shutdown cleanup", async () => {
    const { db, worker } = await setup();
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const writing = worker.run(async (scope) => {
      await scope.execute(append("before cleanup"));
      entered.resolve();
      await release.promise;
      await scope.execute(append("during cleanup"));
    }, allow);
    void writing.catch(allow);
    try {
      await entered.promise;
      markGatewayRestartDraining();
      beginGatewayShutdownCleanup();
      await nextTurn();
      release.resolve();
      await writing;
      expectValues(db, ["before cleanup", "during cleanup"]);
    } finally {
      release.resolve();
      await writing.catch(allow);
      resetGatewayWorkAdmission();
    }
  });
  it.for([
    { entry: "scope", outcome: "revoked" },
    { entry: "single", outcome: "success" },
  ] as const)(
    "awaits both nested preparation hooks before $outcome $entry publication admission",
    ({ entry, outcome }, { signal }) =>
      fixture.run(async () => {
        signal.throwIfAborted();
        const preparation = {
          codeMarker: path.join(root, "code-loading"),
          codeGate: path.join(root, "code-release"),
          commandMarker: path.join(root, "command-preparing"),
          commandGate: path.join(root, "command-release"),
        };
        const { db, worker } = await setup({ preparation });
        const authority = liveAuthority("fixture authority revoked during preparation");
        const command = append("prepared");
        const work =
          entry === "single"
            ? worker.execute(command, authority.assertCurrent)
            : worker.run((scope) => scope.execute(command), authority.assertCurrent);
        void work.catch(allow);
        try {
          await waitForFixtureEntry(receipts, preparation.codeMarker, work, signal);
          expect(fs.existsSync(preparation.commandMarker)).toBe(false);
          expectValues(db, []);
          fs.writeFileSync(preparation.codeGate, "release code loading");
          await waitForFixtureEntry(receipts, preparation.commandMarker, work, signal);
          expectValues(db, []);
          if (outcome === "revoked") {
            authority.revoke();
          }
          fs.writeFileSync(preparation.commandGate, "release command preparation");
          if (outcome === "revoked") {
            await expect(work).rejects.toThrow("fixture authority revoked during preparation");
            expectValues(db, []);
            await worker.run((scope) => scope.execute(append("retry")), allow);
            expectValues(db, ["retry"]);
          } else {
            expect(await work).toBeGreaterThan(0);
            expectValues(db, ["prepared"]);
          }
        } finally {
          fs.writeFileSync(preparation.codeGate, "release for cleanup");
          fs.writeFileSync(preparation.commandGate, "release for cleanup");
          await work.catch(allow);
        }
      }),
  );

  it("keeps reads responsive and sibling writes FIFO", ({ signal }) =>
    fixture.run(async () => {
      signal.throwIfAborted();
      const { db, worker } = await setup();
      const transactionMarker = path.join(root, "transaction");
      let ticks = 0;
      const timer = setInterval(() => ticks++, 10);
      const native = worker.run(
        (scope) => scope.execute(append("worker", { transactionMarker, delayMs: 250 })),
        allow,
      );
      try {
        await waitForFixtureEntry(receipts, transactionMarker, native, signal);
        const observed: string[] = [];
        const writes = ["first", "second"].map((value) =>
          withOpenClawAgentDatabaseWrite(
            options,
            () => {
              observed.push(value);
              db.prepare("INSERT INTO worker_proof(value) VALUES (?)").run(value);
            },
            db,
          ),
        );
        expectValues(db, []);
        await nextTurn();
        expect(observed).toEqual([]);
        expect(await native).toBeGreaterThan(0);
        await Promise.all(writes);
        expect(ticks).toBeGreaterThan(5);
        expect(observed).toEqual(["first", "second"]);
        expectValues(db, ["worker", "first", "second"]);
        expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      } finally {
        clearInterval(timer);
        await native.catch(allow);
      }
    }));

  it("rolls back revoked authority and permits retry", ({ signal }) =>
    fixture.run(async () => {
      signal.throwIfAborted();
      const { db, worker } = await setup();
      const authority = liveAuthority("fixture authority revoked");
      const transactionMarker = path.join(root, "before-commit");
      const work = worker.run(
        (scope) => scope.execute(append("refused", { transactionMarker })),
        authority.assertCurrent,
      );
      void work.catch(allow);
      await waitForFixtureEntry(receipts, transactionMarker, work, signal);
      authority.revoke();
      await expect(work).rejects.toThrow("fixture authority revoked");
      expectValues(db, []);
      await worker.run((scope) => scope.execute(append("retry")), allow);
      expectValues(db, ["retry"]);
    }));

  it.for(["scope", "single"] as const)(
    "drains accepted %s commits before closing",
    (entry, { signal }) =>
      fixture.run(async () => {
        signal.throwIfAborted();
        const { db, worker } = await setup();
        const commitMarker = path.join(root, "accepted-commit");
        const command = append("accepted", { commitMarker });
        const work =
          entry === "single"
            ? worker.execute(command, allow)
            : worker.run((scope) => scope.execute(command), allow);
        await waitForFixtureEntry(receipts, commitMarker, work, signal);
        let closed = false;
        const close = worker.close().then(() => {
          closed = true;
        });
        await nextTurn();
        expect(closed).toBe(false);
        await expect(worker.run(async () => 0, allow)).rejects.toThrow("closed");
        expect(await work).toBeGreaterThan(0);
        await close;
        expectValues(db, ["accepted"]);
      }),
  );

  it("keeps single commands in the shared FIFO while canceling a queued input", async () => {
    const { db, worker } = await setup();
    const entered = createDeferredCore();
    const resume = createDeferredCore();
    const first = worker.run(async (scope) => {
      entered.resolve();
      await resume.promise;
      return scope.execute(append("first"));
    }, allow);
    await Promise.race([entered.promise, first]);
    const cancellation = new AbortController();
    const reason = new Error("Cancel the queued single publication");
    const canceled = worker.execute(append("canceled"), allow, { signal: cancellation.signal });
    const refused = expect(canceled).rejects.toBe(reason);
    cancellation.abort(reason);
    const following = worker.execute(append("following"), allow);
    resume.resolve();
    await Promise.all([first, refused, following]);
    expectValues(db, ["first", "following"]);
  });

  it("preserves command admission errors when cleanup admission fails", async () => {
    const { db, worker } = await setup({ cleanupAdmission: true });
    const commandRefusal = new Error("controlled command admission refusal");
    let refusals = 0;
    const interception = probe.admission(admission, (request, grant, admit) => {
      if (request.stage === "transaction") {
        throw commandRefusal;
      }
      if (isRecord(request.facts) && request.facts.kind === "fixture-cleanup") {
        refusals++;
        throw new Error("controlled publication cleanup admission refusal");
      }
      admit(request, grant);
    });
    await expect(worker.execute(append("failed"), allow)).rejects.toBe(commandRefusal);
    expect(refusals).toBe(1);
    expectValues(db, []);
    interception.mockRestore();

    const following = await openWorker(db);
    expect(await following.execute(append("follower"), allow)).toBeGreaterThan(0);
    expectValues(db, ["follower"]);
  });

  it("does not grant a cleanup transaction after a single read", async () => {
    const { db, worker } = await setup({ closeWriteValue: "must not commit" });
    await expect(worker.execute({ type: "inspect", input: undefined }, allow)).resolves.toBe(0);
    expectValues(db, []);
  });

  it("preserves commits and queued followers after cleanup refusal", async () => {
    const { db, worker } = await setup();
    const committed = createDeferredCore<number>();
    const release = createDeferredCore();
    let refuseCleanup = false;
    let refusals = 0;
    const interception = probe.admission(admission, (request, grant, admit) => {
      if (refuseCleanup && request.stage === "prepare") {
        refuseCleanup = false;
        refusals++;
        throw new Error("controlled publication cleanup admission refusal");
      }
      admit(request, grant);
    });
    const first = worker.run(async (scope) => {
      const result = await scope.execute(append("first"));
      committed.resolve(result);
      await release.promise;
      refuseCleanup = true;
      return result;
    }, allow);
    void first.catch(allow);
    let second: Promise<number> | undefined;
    try {
      const result = await Promise.race([committed.promise, first]);
      expect(result).toBeGreaterThan(0);
      expectValues(db, ["first"]);
      // The test context captures this borrower before the first writer starts cleanup.
      second = worker.run((scope) => scope.execute(append("second")), allow);
      void second.catch(allow);
      release.resolve();
      expect(await first).toBe(result);
      expect(refusals).toBe(1);
      interception.mockRestore();

      expect(await second).toBeGreaterThan(0);
      expectValues(db, ["first", "second"]);
    } finally {
      release.resolve();
      await Promise.allSettled(second ? [first, second] : [first]);
      interception.mockRestore();
    }
  });

  it("retains failed lease cleanup for exact retry", async () => {
    const { db, worker } = await setup();
    const shared = openOpenClawStateDatabase();
    const readLeases = leaseReader(shared, "*");
    const hostLeases = readLeases();
    expect(hostLeases).toHaveLength(1);
    await worker.run((scope) => scope.execute(append("before cleanup")), allow);
    const retainedLeases = readLeases();
    const workerLeases = retainedLeases.filter(
      (row) => !hostLeases.some((host) => host.lease_id === row.lease_id),
    );
    expect(workerLeases).toHaveLength(1);
    const selection = { agentId: options.agentId, path: options.path };
    leaseCleanupFault.enable();
    const failures: unknown[] = [];
    try {
      const closing = await Promise.allSettled(revokeAgentDatabaseResources(selection));
      const causes = (error: unknown): unknown[] =>
        error instanceof AggregateError ? error.errors.flatMap(causes) : [error];
      const cleanupErrors = closing.flatMap((result) =>
        result.status === "rejected" ? causes(result.reason) : [],
      );
      expect(cleanupErrors.length).toBeGreaterThan(0);
      for (const error of cleanupErrors) {
        expect(error).toMatchObject({ message: "controlled worker lease cleanup failure" });
      }
      expect(readLeases()).toEqual(retainedLeases);
      await expect(worker.run(async () => 0, allow)).rejects.toThrow("closed");
      const open = () => openWorker(db);
      await expect(open()).rejects.toThrow("resources are closing");
      expect(readLeases()).toEqual(retainedLeases);
      leaseCleanupFault.disable();
      const retried = await Promise.allSettled(revokeAgentDatabaseResources(selection));
      expect(retried).not.toContainEqual(expect.objectContaining({ status: "rejected" }));
      expect(readLeases()).toEqual(hostLeases);
      const recovered = await open();
      await recovered.run((scope) => scope.execute(append("after cleanup")), allow);
      expectValues(db, ["before cleanup", "after cleanup"]);
      expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    } catch (error) {
      failures.push(error);
    } finally {
      leaseCleanupFault.disable();
      const cleanup = await Promise.allSettled(revokeAgentDatabaseResources(selection));
      for (const result of cleanup) {
        if (result.status === "rejected") {
          failures.push(result.reason);
        }
      }
    }
    throwSqliteLifecycleErrors(failures, "Publication fixture and cleanup failed");
  });
});

type V2Worker = OpenClawAgentSqliteWorkerStoreV2<AgentOperations>;

async function openV2Worker(
  workerOptions: Partial<Parameters<typeof openWorkerStoreV2>[2]> = {},
  source: Parameters<typeof openWorkerStoreV2>[1] = { version: 2, assertCurrent: allow },
) {
  const worker = await openWorkerStoreV2<AgentOperations>(options, source, {
    ...workerModule(),
    ...workerOptions,
  });
  workers.add(worker);
  return worker;
}

function proofDatabase() {
  const { db } = openDatabase(options);
  db.exec("CREATE TABLE worker_proof (value TEXT NOT NULL)");
  return db;
}

it.each(["standalone", "pinned reader", "external reader"] as const)(
  "settles the last V2 worker before global drain: %s",
  async (scenario) => {
    const host = proofDatabase();
    await closeOpenClawAgentDatabasesAsync(root);
    expect(host.isOpen).toBe(false);

    using posts = vi.spyOn(Worker.prototype, "postMessage");
    const worker = await openV2Worker();
    const threadId = await worker.execute(append("before"), allow);
    const native = posts.mock.contexts.find(
      (target): target is Worker => target instanceof Worker && target.threadId === threadId,
    );
    expect(native?.threadId).toBeGreaterThan(0);
    const opened =
      scenario === "standalone"
        ? undefined
        : openOpenClawAgentDatabaseReadOnly(
            options,
            scenario === "pinned reader" ? { lifecycle: "agent" } : {},
          );
    if (opened && !opened.found) {
      throw new Error("Missing agent reader");
    }
    const reader = opened?.database;
    const shared = openOpenClawStateDatabase();
    const releaseState = retainOpenClawStateDatabaseForIdle(shared);
    const leases = leaseReader(shared);
    const sealPath = `${options.path}.seal`;
    try {
      expect(leases()).toHaveLength(1);
      expect(fs.existsSync(sealPath)).toBe(false); // The setup handle's seal cannot satisfy close.
      if (reader) {
        reader.db.exec("BEGIN");
        expectValues(reader.db, ["before"]);
      }
      markGatewayRestartDraining();
      beginGatewayShutdownCleanup();
      if (reader) {
        expect(await worker.execute(append("cleanup"), allow)).toBe(threadId);
      }
      await worker.close();
      expect(native?.threadId).toBe(-1);
      expect(leases()).toHaveLength(0);

      if (reader) {
        expectValues(reader.db, ["before"]);
        expect(fs.statSync(`${options.path}-wal`).size).toBeGreaterThan(0);
        expect(fs.existsSync(sealPath)).toBe(false);
        await closeOpenClawAgentDatabasesAsync(root);
        expect(leases()).toHaveLength(0);
        if (scenario === "external reader") {
          expectValues(reader.db, ["before"]);
          expect(fs.existsSync(sealPath)).toBe(false);
          return;
        }
        expect(reader.db.isOpen).toBe(false);
      }
      expect(
        readSqliteCleanCloseSeal(options.path, fs.statSync(options.path, { bigint: true })),
      ).toBeDefined();
      const mainOnly = path.join(root, "main-only.sqlite");
      fs.copyFileSync(options.path, mainOnly);
      using checkpointed = openNodeSqliteDatabase(mainOnly, { readOnly: true });
      expectValues(checkpointed, reader ? ["before", "cleanup"] : ["before"]);
    } finally {
      reader?.close();
      resetGatewayWorkAdmission();
      releaseState();
    }
  },
);

describeSpawnTransports(
  "Gateway shutdown with delayed child cleanup",
  () => {
    it("seals after the transcript planner releases its lease and supervised cleanup expires", async () => {
      proofDatabase();
      await closeOpenClawAgentDatabasesAsync(root);
      const writer = await openV2Worker();
      await writer.execute(append("committed"), allow);
      {
        using checkpoint = openNodeSqliteDatabase(options.path);
        expect(checkpoint.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({
          busy: 0,
        });
      }
      const shared = openOpenClawStateDatabase();
      const releaseState = retainOpenClawStateDatabaseForIdle(shared);
      const leases = leaseReader(shared);
      const leaseId = `${TRANSCRIPT_PLANNER_LEASE_PREFIX}${randomUUID()}`;
      const planned = createDeferredCore();
      const finish = createDeferredCore();
      const planner = runSessionTranscriptReconcileOperation(async (owner) => {
        const task = await owner.startTask({
          mode: "disk",
          ...options,
          stateDir: resolveStateDir(),
          externallySupervised: false,
          leaseId,
          sessionIds: [],
        });
        try {
          const [message] = await once(task.port, "message");
          expect(message).toMatchObject({ type: "done" });
          planned.resolve();
          await finish.promise;
        } finally {
          task.port.postMessage({ type: "release" }, []);
          expect(await task.leaseRelease).toMatchObject({ released: true });
        }
      }, options);
      const supervisor = createProcessSupervisor();
      const scopeKey = "shutdown-seal-fixture";
      const releaseScope = supervisor.acquireScopeCleanup(scopeKey, {
        processTree: "required-all",
      });
      const pidPath = path.join(root, "escapee.pid");
      let descendantPid: number | undefined;
      try {
        await Promise.race([planned.promise, planner]);
        expect(leases()).toHaveLength(2);
        expect(leases()).toContainEqual({ lease_id: leaseId });
        const restorePlatform = mockProcessPlatform("darwin");
        const child = await supervisor
          .spawn({
            mode: "anchored-shell",
            scopeKey,
            cwd: root,
            command: `perl -e '$SIG{TERM}="IGNORE"; setpgrp(0,0); open my $f, ">", "escapee.pid"; print $f $$; close $f; exec "sleep", "15"'; :`,
          })
          .finally(() => restorePlatform.mockRestore());
        await expect
          .poll(() => {
            if (fs.existsSync(pidPath)) {
              descendantPid = Number(fs.readFileSync(pidPath, "utf8"));
            }
            return descendantPid ?? 0;
          })
          .toBeGreaterThan(0);
        markGatewayRestartDraining();
        beginGatewayShutdownCleanup();
        await writer.close();
        expect(fs.existsSync(`${options.path}.seal`)).toBe(false);
        const transcriptShutdown = closeSessionTranscriptReconcileWorkerPool();
        finish.resolve();
        await Promise.all([planner, transcriptShutdown]);
        const budget = { deadline: performance.now() + 750, warn() {} };
        const supervisorShutdown = runWithProcessCleanupBudget(budget, () =>
          supervisor.shutdown().catch((error: unknown) => error),
        );
        await expect(child.waitForExtinction?.()).rejects.toThrow(
          "service child cleanup did not complete before its hard deadline",
        );
        await supervisorShutdown;
        expect(descendantPid && isAlive(descendantPid)).toBe(true);
        await closeOpenClawAgentDatabasesAsync(root);
        expect(leases()).toEqual([]);
        expect(
          readSqliteCleanCloseSeal(options.path, fs.statSync(options.path, { bigint: true })),
        ).toBeDefined();
      } finally {
        killPidIfAlive(descendantPid);
        await supervisor.shutdown().catch(() => {});
        await releaseScope().catch(() => {});
        finish.resolve();
        await planner.catch(() => {});
        resetGatewayWorkAdmission();
        releaseState();
      }
    });
  },
  process.versions.bun ? ["native"] : ["broker"],
);

it.each(["preparing", "replied"])("keeps the agent writer on read abort: %s", async (phase) => {
  const profile = getResourceProfile();
  initializeGatewayResourceProfile({ profile: "lean" });
  const readUrl = resolveRuntimeProcessEntrypointUrl("stateRead");
  const pool = createStateReadPool(readUrl);
  try {
    proofDatabase();
    await closeOpenClawAgentDatabasesAsync(root);
    const writer = await openV2Worker();
    const thread = await writer.execute(append("before abort"), allow);
    const state = openOpenClawStateDatabase();
    const request = {
      databasePath: state.path,
      location: state.path,
      context: { environment: { OPENCLAW_STATE_DIR: root } },
      command: { type: "updateRuns.list", input: {} },
      checkFreshAdmission: false,
    } as const;
    expect(await pool.run(request, {})).toMatchObject({ ok: true, runs: [] });
    // Every lane of a lean read pool runs in the shared host.
    expect(claimsSharedHostSlot(readUrl)).toBe(true);
    expect(
      claimsSharedHostSlot(
        resolveRuntimeProcessEntrypointUrl("sqliteStore"),
        sharedHostSqliteKeys.agent,
      ),
    ).toBe(false);
    const controller = new AbortController();
    const progress = new Int32Array(new SharedArrayBuffer(4));
    using posts = vi.spyOn(MessagePort.prototype, "postMessage");
    const prepare = vi.fn(() => Promise.resolve(request));
    const task = pool.runTask(phase === "preparing" ? prepare : request, {
      signal: controller.signal,
      progressSignal: progress,
    });
    if (phase === "preparing") {
      // The slot is assigned, but the input factory's promise cannot deliver until we yield.
      expect(prepare).toHaveBeenCalledOnce();
    } else {
      // A noninteractive read only signals after posting its terminal reply. Keep port delivery queued.
      expect(Atomics.wait(progress, 0, 0, 5_000)).not.toBe("timed-out");
    }
    const reason = new Error("reader stopped");
    controller.abort(reason);
    await expect(task.result).rejects.toBe(reason);
    await task.close({ retire: true });
    const sent = posts.mock.calls.some(([msg]) => isRecord(msg) && msg.input === request);
    expect(sent).toBe(phase === "replied");
    expect(await writer.execute(append("after abort"), allow)).toBe(thread);
    await writer.close();
    await closeOpenClawAgentDatabasesAsync(root);
    expect(
      readSqliteCleanCloseSeal(options.path, fs.statSync(options.path, { bigint: true })),
    ).toBeDefined();
  } finally {
    await pool.close();
    initializeGatewayResourceProfile({ profile });
  }
});

async function expectReadmission(
  db: ReturnType<typeof proofDatabase>,
  worker: V2Worker,
  prior: string[] = [],
) {
  await expect(worker.execute(append("still refused"), allow)).rejects.toThrow();
  const recovered = await openV2Worker();
  expect(await recovered.execute(append("readmitted"), allow)).toBeGreaterThan(0);
  expectValues(db, [...prior, "readmitted"]);
}
function observeTerminal(worker: V2Worker) {
  const terminal = createDeferredCore();
  worker.terminalSignal.addEventListener("abort", () => terminal.resolve(), { once: true });
  return terminal.promise;
}

it("V2 aborts a throwing admission observer before dispatch and permits a following write", async () => {
  const db = proofDatabase();
  const refusal = new Error("controlled admission observer refusal");
  const observed: admission.SqliteWorkerOperationAdmission[] = [];
  const onAdmitted = vi.fn();
  let refuse = true;
  const worker = await openV2Worker({
    onAdmitted,
    observeAdmission(owner) {
      if (refuse) {
        observed.push(owner);
        throw refusal;
      }
    },
  });
  using dispatch = vi.spyOn(Worker.prototype, "postMessage");

  await expect(worker.execute(append("refused"), allow)).rejects.toBe(refusal);
  expect(observed).toHaveLength(1);
  const failed = observed[0];
  if (!failed) {
    throw new Error("Expected the actual worker-store admission observer");
  }
  expect(() => failed.observeRequests(allow)).toThrow(
    "SQLite request observation is already bound or closed",
  );
  expect(
    dispatch.mock.calls.some(
      ([message]) => isRecord(message) && message.operationAdmission === failed.port,
    ),
  ).toBe(false);
  expect(onAdmitted).not.toHaveBeenCalled();
  expectValues(db, []);

  refuse = false;
  expect(await worker.execute(append("follower"), allow)).toBeGreaterThan(0);
  expectValues(db, ["follower"]);
  await worker.close();
});

it.each([false, true])(
  "V2 preserves absence and prepares alongside a captured creator: %s",
  async (concurrentCreator) => {
    if (concurrentCreator) {
      executions.add(
        captureExecution(options, {
          expectedCreationIdentity: readDatabasePathIdentitySync(options.path),
        }),
      );
    }
    const worker = await openV2Worker();
    if (!concurrentCreator) {
      expect(
        await worker.executeExisting({ type: "inspect", input: undefined }, allow),
      ).toBeUndefined();
    }
    expect(fs.existsSync(options.path)).toBe(false);
    await worker.prepare();
    expect(fs.existsSync(options.path)).toBe(true);
    const { db } = openDatabase(options);
    db.exec("CREATE TABLE worker_proof (value TEXT NOT NULL)");
    expect(await worker.execute(append("worker-owned"), allow)).toBeGreaterThan(0);
    expectValues(db, ["worker-owned"]);
    await worker.close();
    expect(worker.terminalSignal.aborted).toBe(false);
    await expect(worker.prepare()).rejects.toThrow("closed");
    await expect(worker.execute({ type: "inspect", input: undefined }, allow)).rejects.toThrow(
      "closed",
    );
  },
);

it.for(["owner revocation", "crash", "exit", "resource revocation"] as const)(
  "V2 settles %s and readmits through a fresh worker",
  async (failure, { signal }) => {
    const db = proofDatabase();
    const authority = liveAuthority("V2 owner revoked");
    const worker = await openV2Worker(
      {
        onAdmitted(request) {
          if (failure === "owner revocation" && request.stage === "transaction") {
            authority.revoke();
          }
        },
      },
      { version: 2, assertCurrent: authority.assertCurrent },
    );
    const terminal = observeTerminal(worker);
    if (failure === "owner revocation") {
      await expect(worker.execute(append("refused"), allow)).rejects.toThrow("V2 owner revoked");
    } else if (failure === "resource revocation") {
      let revoked: Promise<void> | undefined;
      let terminalBeforePublication: boolean | undefined;
      const committedAtNotification: unknown[] = [];
      worker.terminalSignal.addEventListener("abort", () => {
        committedAtNotification.push(db.prepare("SELECT value FROM worker_proof").all());
      });
      const accepted = worker.run(async (scope) => {
        const result = await scope.execute(append("accepted"));
        // Revoke after native COMMIT, but before publication settles.
        revoked = Promise.all(revokeAgentDatabaseResources(options)).then(allow);
        void revoked.catch(allow);
        terminalBeforePublication = worker.terminalSignal.aborted;
        return result;
      }, allow);
      expect(await withinTest(accepted, signal)).toBeGreaterThan(0);
      await withinTest(terminal, signal);
      await revoked;
      expect(terminalBeforePublication).toBe(false);
      expect(committedAtNotification).toEqual([[{ value: "accepted" }]]);
    } else {
      const failed = worker.execute({ type: "failWorker", input: failure }, allow);
      const queued = worker.execute(append("must not write"), allow);
      expect(await withinTest(Promise.allSettled([failed, queued]), signal)).toEqual([
        { status: "rejected", reason: expect.any(Error) },
        { status: "rejected", reason: expect.any(Error) },
      ]);
      await withinTest(terminal, signal);
      expect(worker.terminalSignal.aborted).toBe(true);
      expect(worker.terminalSignal.reason).toMatchObject({
        message: expect.stringMatching(/worker|exit|crash/i),
      });
    }
    await withinTest(terminal, signal);
    expect(worker.terminalSignal.reason).toBeInstanceOf(Error);
    const reason: unknown = worker.terminalSignal.reason;
    if (failure === "owner revocation") {
      expect(reason).toMatchObject({ message: "V2 owner revoked" });
      expectValues(db, []);
    } else if (failure === "crash" || failure === "exit") {
      await expect(worker.prepare()).rejects.toThrow();
    }
    await expectReadmission(db, worker, failure === "resource revocation" ? ["accepted"] : []);
    if (failure === "crash" || failure === "exit") {
      await worker.close();
      expect(worker.terminalSignal.reason).toBe(reason);
    }
  },
);

it("attributes cold worker reservations to bounded commands and actual outer transactions", async () => {
  const diagnostics = channel("openclaw.agent-database.reservation");
  const observations: unknown[] = [];
  const observe = (message: unknown) => observations.push(message);
  diagnostics.subscribe(observe);
  try {
    await runWorkerWrite(options, async () => {
      const store = await openSqliteWorkerStore<FixtureOperations>({
        moduleUrl: new URL("../infra/sqlite-worker-store.test-support.ts", import.meta.url),
        databasePath: options.path,
        input: undefined,
      });
      try {
        const execute = (
          type: FixtureOperations["database.domain.execute"]["input"]["command"]["type"],
          value: string,
        ) =>
          store.execute({
            type: "database.domain.execute",
            input: { command: { type, input: { value } } },
          });
        await execute("session.actor.appendTranscriptEvent", "private-committed");
        await expect(
          execute("session.private-customer-command", "private-rolled-back"),
        ).rejects.toThrow("Fixture transaction rolled back");
        expect(await store.execute({ type: "read", input: undefined })).toEqual([
          "private-committed",
        ]);
      } finally {
        await store.close();
      }
    });
    expect(observations).toEqual([
      expect.objectContaining({
        operation: "worker",
        workerOperations: [
          "open",
          "session.actor.appendTranscriptEvent",
          "sessions",
          "execute",
          "close",
        ],
        transactionCount: 2,
      }),
    ]);
    const serialized = JSON.stringify(observations);
    expect(serialized).not.toContain("private");
    expect(serialized).not.toContain(options.path);
  } finally {
    diagnostics.unsubscribe(observe);
  }
});
