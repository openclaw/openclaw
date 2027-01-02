import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { runGatewayCloseSteps } from "../../gateway/server-shutdown.js";
import { GatewayScheduler } from "../../infra/gateway-scheduler.js";
import * as pathExistence from "../../infra/path-existence.js";
import { registerProcessExitCleanup } from "../../infra/process-exit-cleanup.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import type { SqliteWorkerOperationSettlement } from "../../infra/sqlite-worker-operation-settlement.js";
import { LegacyPluginSdkResourceHost } from "../../plugins/legacy-sdk-resource-host.js";
import { createOwnedTestInstance } from "../../plugins/plugin-instance.test-support.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import * as pidAlive from "../../shared/pid-alive.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import * as stateWorker from "../../state/openclaw-state-worker-store.js";
import { withoutMainThreadSql as withoutHostSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { git } from "./git-fixture.test-support.js";
import * as gitLock from "./git-lock.js";
import { lockState } from "./git-lock.js";
import * as registryRead from "./registry-read.js";
import { claimWorktreeRemovalRow, releaseWorktreeRunLeaseRow } from "./registry.js";
import { prepareWorktreeRunEndClose, withWorktreeRunEnd } from "./run-end-lifecycle.js";
import { releaseWorktreeRunLeaseRowAsync } from "./run-lease-store.js";
import * as runLeaseStore from "./run-lease-store.js";
import { admitWorktreeRunLeaseInDatabase } from "./run-lease-store.kernel.js";
import {
  abortWorktreeRemoval,
  acquireWorktreeRunLease,
  claimWorktreeRemoval,
  resolveWorktreeForPath,
} from "./run-lease.js";
import { hasLiveWorktreeRunLease, testing as runLeaseTesting } from "./run-lease.test-support.js";
import { ManagedWorktreeService } from "./service.js";
import { useManagedWorktreeTestRepository } from "./service.test-support.js";
import type { ManagedWorktreeRecord } from "./types.js";

describe("worktree run lease", () => {
  const initializeRepository = useManagedWorktreeTestRepository();
  const caseTempDirs = useAutoCleanupTempDirTracker((cleanup) => {
    afterEach(async () => {
      vi.useRealTimers();
      await closeOpenClawStateDatabaseAsync();
      vi.restoreAllMocks();
      resetConfigRuntimeState();
      runLeaseTesting.resetForTest();
      vi.unstubAllEnvs();
      closeOpenClawStateDatabaseForTest();
      cleanup();
    });
  });
  let root: string;
  let repo: string;
  let env: NodeJS.ProcessEnv;
  let service: ManagedWorktreeService;
  let created: ManagedWorktreeRecord;

  beforeEach(async () => {
    root = await fs.realpath(caseTempDirs.make("openclaw-run-lease-"));
    repo = await initializeRepository(root);
    env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "openclaw-state") };
    vi.stubEnv("OPENCLAW_STATE_DIR", env.OPENCLAW_STATE_DIR);
    setRuntimeConfigSnapshot({}, {});
    service = new ManagedWorktreeService({ env });
    created = await service.create({
      repoRoot: repo,
      name: "run-lease-session",
      baseRef: "HEAD",
      ownerKind: "session",
      ownerId: "agent:main:run-lease",
    });
  });

  const acquire = (options: Parameters<typeof acquireWorktreeRunLease>[1] = {}) =>
    acquireWorktreeRunLease(created.id, { env, ...options });
  const live = () => hasLiveWorktreeRunLease(env, created.id);
  const lock = () => lockState(created);
  const claim = (token = "remover") => claimWorktreeRemoval(env, { worktreeId: created.id, token });
  async function expectCustody(retained: boolean) {
    expect(live()).toBe(retained);
    expect(await lock()).toEqual(retained ? { kind: "live", pid: process.pid } : { kind: "none" });
  }
  function failUnlockWhile(failing: () => boolean) {
    const unlock = gitLock.unlockWorktree;
    vi.spyOn(gitLock, "unlockWorktree").mockImplementation(async (record) => {
      if (failing()) {
        throw new Error("simulated git unlock failure");
      }
      await unlock(record);
    });
  }

  function seedRunLease(token: string, pid: number, startTime: number) {
    runOpenClawStateWriteTransaction(
      ({ db }) =>
        admitWorktreeRunLeaseInDatabase(db, {
          worktreeId: created.id,
          token,
          pid,
          startTime,
          now: 1,
        }),
      { env },
    );
  }

  it("shares receipt-settlement custody with an active local run", async () => {
    const activeRun = await acquire();
    let receipt: Awaited<ReturnType<typeof acquire>> | undefined;
    try {
      receipt = await acquire({ allowMissingCheckout: true });
      await expectCustody(true);
      await receipt.release();
      await expectCustody(true);
    } finally {
      await receipt?.release();
      await activeRun.release();
    }
    await expectCustody(false);
  });

  it("shares concurrent runs with SQL-free admission and refcounted Git custody", async () => {
    const unregister = registerProcessExitCleanup(() => {});
    const exitListeners = process.listenerCount("exit");
    let parent: Awaited<ReturnType<typeof acquireWorktreeRunLease>> | undefined;
    let child: typeof parent;
    try {
      [parent, child] = await withoutHostSql(() => Promise.all([acquire(), acquire()]));
      expect(process.listenerCount("exit")).toBe(exitListeners);
      await expectCustody(true);
      await withoutHostSql(() => parent!.release());
      await expectCustody(true);

      await child.release();
      await expectCustody(false);
      for (let turn = 0; turn < 8; turn++) {
        const lease = await acquire();
        await lease.release();
        expect(process.listenerCount("exit")).toBe(exitListeners);
      }
    } finally {
      await Promise.all([parent?.release(), child?.release()]);
      unregister();
    }
  });

  it.each(["checkout", "Git admin directory"])(
    "rejects admission when the %s is missing",
    async (missing) => {
      const knownFile = path.join(created.path, "README.md");
      const original =
        missing === "checkout"
          ? created.path
          : await git(created.path, "rev-parse", "--absolute-git-dir");
      const displaced = path.join(root, "checkout-aside");
      await fs.rename(original, displaced);
      let admitted: Awaited<ReturnType<typeof acquireWorktreeRunLease>> | undefined;

      try {
        const acquisition = acquire().then((lease) => (admitted = lease));
        await expect(acquisition).rejects.toThrow(
          missing === "checkout"
            ? "managed worktree checkout is missing"
            : `managed worktree is unusable because its Git removal guard could not be acquired: ${created.path}`,
        );
        if (missing !== "checkout") {
          await expect(acquisition).rejects.toMatchObject({ cause: expect.any(Error) });
        }
        expect(live()).toBe(false);
        expect(
          await fs.readFile(
            missing === "checkout" ? path.join(displaced, "README.md") : knownFile,
            "utf8",
          ),
        ).toBe("base\n");
        if (missing === "checkout") {
          await expect(fs.stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
        }
      } finally {
        await admitted?.release();
        await fs.rename(displaced, original);
      }

      const lease = await acquire();
      await lease.release();
      expect(live()).toBe(false);
    },
  );

  it.each(["unlocked", "externally locked"] as const)(
    "settles the old run after restoring an %s checkout",
    async (restoredLock) => {
      const lease = await acquire();
      try {
        await expectCustody(true);
        await git(repo, "worktree", "remove", "--force", "--force", created.path);
        await expect(fs.stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
        const restored = await service.restore({ id: created.id });
        expect(restored).toMatchObject({ id: created.id, path: created.path });
        if (restoredLock === "externally locked") {
          await git(repo, "worktree", "lock", "--reason", "operator backup", restored.path);
        }

        await expect(lease.release()).resolves.toBeUndefined();
        expect(live()).toBe(false);
        if (restoredLock === "externally locked") {
          expect(await lock()).toEqual({ kind: "foreign", reason: "operator backup" });
          await git(repo, "worktree", "unlock", restored.path);
        }

        const next = await acquire();
        try {
          await expectCustody(true);
        } finally {
          await next.release();
        }
        await expectCustody(false);
      } finally {
        await lease.release().catch(() => runLeaseTesting.resetForTest());
      }
    },
  );

  it("releases received work's run lease before shutdown closes plugin state admission", async () => {
    const host = new LegacyPluginSdkResourceHost();
    const scheduler = new GatewayScheduler();
    host.bindScheduler(scheduler);
    const instance = createOwnedTestInstance("worktree-drain-fixture");
    const connectionWork = new AsyncWorkScope();
    const held = createDeferred();
    const release = createDeferred();
    const runEnd = prepareWorktreeRunEndClose();
    const work = connectionWork.track(() =>
      host.run(() =>
        instance.run(async () => {
          const lease = await acquire();
          held.resolve();
          await release.promise;
          await lease.release();
        }),
      ),
    );
    const outcome = work.then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await Promise.race([held.promise, work]);
      await expectCustody(true);
      markGatewayRestartDraining("stop (SIGTERM)");
      runEnd.beginClose();
      scheduler.beginClose();
      connectionWork.beginClose();
      const close = runGatewayCloseSteps({
        owner: {
          connectionWork,
          stopConnectionDependentSidecars: async () => {
            release.resolve();
          },
          stopRegisteredGatewayLifetimeSidecars: async () => {},
          stopRegisteredPostReadySidecars: async () => {},
          runClosePrelude: async () => {},
          sealAndJoinRegisteredSidecarStops: async () => {},
        },
        close: async () => {
          await runEnd.drain();
          await host.drainWork();
          await scheduler.stop();
          await host.close();
        },
        onError: () => {},
      });
      await expect(close).resolves.toBeUndefined();
      expect(await outcome).toBeUndefined();
      await expectCustody(false);
      expect(() => host.assertSharedStateAdmission()).toThrow("admission is closed");
    } finally {
      release.resolve();
      await outcome;
      await runLeaseTesting.drainPendingCleanupsForTest();
      await runEnd.drain().catch(() => {});
      await host.close();
      await scheduler.stop();
      resetGatewayWorkAdmission();
    }
  });

  it.each([
    { settlement: "completed", guard: "live" },
    { settlement: "unknown", guard: "live" },
    { settlement: "completed", guard: "pending unlock" },
  ] as const)(
    "settles a lost admission reply with $settlement native outcome and a $guard Git guard",
    async ({ settlement, guard }) => {
      const incumbent = await acquire();
      let failUnlock = true;
      if (guard === "pending unlock") {
        failUnlockWhile(() => failUnlock);
        await expect(incumbent.release()).rejects.toThrow("cleanup did not settle");
      }
      const accepted = createDeferred<SqliteWorkerOperationSettlement>();
      const reported = createDeferred<SqliteWorkerOperationSettlement>();
      const deliveryFailure = new Error("Run lease admission reply was lost");
      const execute = stateWorker.runOpenClawStateWorkerOperation;
      let admittedToken: string | undefined;
      const delivery = vi
        .spyOn(stateWorker, "runOpenClawStateWorkerOperation")
        .mockImplementation((context, operation, options) => {
          const admission = options?.createAdmission;
          let admitting = false;
          return execute(
            context,
            (scope) =>
              operation({
                execute: async (command, executionOptions) => {
                  admitting = command.type === "worktrees.admitRunLease";
                  if (command.type !== "worktrees.admitRunLease") {
                    return scope.execute(command, executionOptions);
                  }
                  if (!admission) {
                    throw new Error("Expected retained run lease admission");
                  }
                  await scope.execute(command, executionOptions);
                  failUnlock = false;
                  throw deliveryFailure;
                },
              }),
            {
              ...options,
              createAdmission:
                admission &&
                ((retained) =>
                  admission(
                    admitting
                      ? {
                          settled: retained.settled.then((native) => {
                            accepted.resolve(native);
                            return reported.promise;
                          }),
                        }
                      : retained,
                  )),
            },
          );
        });
      const acquisition = acquire();
      const result = acquisition.then(
        (lease) => ({ ok: true as const, lease }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      const { db } = openOpenClawStateDatabase({ env });
      const tokens = () =>
        db
          .prepare("SELECT lease_key FROM state_leases WHERE scope = ? ORDER BY lease_key")
          .all(`worktree-run:${created.id}`)
          .map((row) => row.lease_key);
      const incumbentTokens = guard === "live" ? [incumbent.token] : [];
      try {
        const native = await Promise.race([
          accepted.promise,
          result.then(() => {
            throw new Error("Admission failed before native settlement");
          }),
        ]);
        expect(native.kind).toBe("completed");
        const insertedTokens = tokens().filter((token) => token !== incumbent.token);
        expect(insertedTokens).toHaveLength(1);
        const insertedToken = insertedTokens[0];
        if (typeof insertedToken !== "string") {
          throw new Error("Expected an admitted lease token");
        }
        admittedToken = insertedToken;
        expect(tokens()).toEqual([...incumbentTokens, admittedToken].toSorted());
        reported.resolve(
          settlement === "completed" ? native : { kind: "unknown", error: deliveryFailure },
        );
        if (settlement === "unknown") {
          await expect(result).resolves.toMatchObject({
            ok: false,
            error: { code: "outcome-unknown", cause: deliveryFailure },
          });
        } else {
          const recovered = await acquisition;
          expect(recovered).toMatchObject({ id: created.id, token: admittedToken });
          expect(tokens()).toEqual([...incumbentTokens, admittedToken].toSorted());
          expect(await lock()).toEqual({ kind: "live", pid: process.pid });
          await runLeaseTesting.drainPendingCleanupsForTest();
          expect(tokens()).toEqual([...incumbentTokens, admittedToken].toSorted());
          expect(await lock()).toEqual({ kind: "live", pid: process.pid });
          await recovered.release();
        }
        const remaining =
          settlement === "unknown"
            ? [...incumbentTokens, admittedToken].toSorted()
            : incumbentTokens;
        expect(tokens()).toEqual(remaining);
        expect(await lock()).toEqual(
          guard === "live" ? { kind: "live", pid: process.pid } : { kind: "none" },
        );
        await runLeaseTesting.drainPendingCleanupsForTest();
        expect(tokens()).toEqual(remaining);
        expect(await lock()).toEqual(
          guard === "live" ? { kind: "live", pid: process.pid } : { kind: "none" },
        );
      } finally {
        reported.resolve({ kind: "completed" });
        const outcome = await result;
        delivery.mockRestore();
        if (outcome.ok) {
          await outcome.lease.release();
        }
        if (settlement === "unknown") {
          await incumbent.release().catch(() => {});
          runLeaseTesting.resetForTest();
        } else {
          await incumbent.release().catch(() => {});
          if (admittedToken) {
            await releaseWorktreeRunLeaseRowAsync(env, created.id, admittedToken);
          }
          failUnlock = false;
          await runLeaseTesting.drainPendingCleanupsForTest();
        }
      }
    },
  );

  it("excludes runs and publishers for the lifetime of an exclusive publication lease", async () => {
    const running = await acquire();
    await expect(acquire({ exclusive: true })).rejects.toThrow("in use");
    await running.release();
    const publication = await acquire({ exclusive: true });
    await expect(acquire()).rejects.toThrow("in use");
    await expect(acquire({ exclusive: true })).rejects.toThrow("in use");
    await expect(claim("remove-during-publication")).rejects.toThrow();
    await publication.release();
    const nextRun = await acquire();
    await nextRun.release();
    expect(live()).toBe(false);
  });

  it("acquires a Git guard after a previous acquisition failed to read the registry", async () => {
    vi.spyOn(registryRead, "readRegistryWorktree").mockImplementationOnce(async () => {
      throw new Error("simulated registry read failure");
    });

    await expect(acquire()).rejects.toThrow("simulated registry read failure");
    expect(live()).toBe(false);

    const lease = await acquire();
    expect(await lock()).toEqual({ kind: "live", pid: process.pid });
    await lease.release();
    expect(await lock()).toEqual({ kind: "none" });
  });

  it("retains the selected nested-workspace identity through lease admission", async () => {
    const nested = path.join(created.path, "workspace");
    await fs.mkdir(nested);

    const selected = await resolveWorktreeForPath({ candidatePaths: [nested] });
    expect(selected?.record.id).toBe(created.id);

    const lease = await acquire({ source: selected });
    await expect(claim()).rejects.toThrow("worktree is busy");
    await lease.release();

    openOpenClawStateDatabase({ env })
      .db.prepare("UPDATE worktrees SET branch = ? WHERE id = ?")
      .run("replacement-branch", created.id);
    await expect(acquire({ source: selected })).rejects.toThrow(/changed/);
    await expectCustody(false);
  });

  it("resolves candidate aliases without probing canonical registry paths", async () => {
    const nested = path.join(created.path, "workspace");
    const alias = path.join(root, "workspace-alias");
    await fs.mkdir(nested);
    await fs.symlink(nested, alias, process.platform === "win32" ? "junction" : "dir");
    const resolve = vi.spyOn(pathExistence, "realpathOrResolve");
    for (const candidate of [alias, nested, `${created.path}-sibling`]) {
      resolve.mockClear();
      const selected = await resolveWorktreeForPath({
        candidatePaths: [undefined, candidate, candidate],
      });
      expect(selected?.record.id).toBe(candidate.endsWith("-sibling") ? undefined : created.id);
      expect(resolve.mock.calls).toEqual([[candidate]]);
    }
    await service.remove({ id: created.id, reason: "manual-delete", allowSnapshotLoss: true });
    expect(await resolveWorktreeForPath({ candidatePaths: [nested] })).toBeUndefined();
    await expect(
      resolveWorktreeForPath({
        sessionEntry: { worktree: { id: created.id } },
        candidatePaths: [alias],
      }),
    ).rejects.toThrow("managed worktree was removed");
  });

  it("prunes a dead owner lease so removal can proceed", async () => {
    seedRunLease("dead-owner", 2_147_483_647, 4242);
    expect(live()).toBe(false);
    await expect(claim()).resolves.toBeUndefined();
  });

  it("prunes a reused pid whose start time no longer matches", async () => {
    seedRunLease("reused-pid", process.pid, 111);
    const processStart = vi.spyOn(pidAlive, "getFileLockProcessStartTime").mockReturnValue(222);

    expect(live()).toBe(false);
    processStart.mockRestore();

    const lease = await acquire();
    expect(lease.token).not.toBe("reused-pid");
    expect(live()).toBe(true);
    await lease.release();
    expect(live()).toBe(false);
  });

  it("recovers admission when the remover died before finalizing the removal", async () => {
    await claimWorktreeRemovalRow(env, {
      worktreeId: created.id,
      token: "remover",
      pid: 2_147_483_647,
      startTime: null,
      now: 1,
    });

    const lease = await acquire();
    expect(lease.token).toBeTruthy();
    await lease.release();
  });

  it("recovers a transient release failure within a single release call", async () => {
    const lease = await acquire();

    let attempts = 0;
    vi.spyOn(runLeaseStore, "releaseWorktreeRunLeaseRowAsync").mockImplementation(
      async (rowEnv, id, token) => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("simulated state database failure");
        }
        releaseWorktreeRunLeaseRow(rowEnv, id, token);
      },
    );

    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const release = lease.release();
    let concurrentReleaseSettled = false;
    const concurrentRelease = lease.release().then(() => {
      concurrentReleaseSettled = true;
    });
    await Promise.resolve();
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(24);
    expect(attempts).toBe(1);
    expect(concurrentReleaseSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await release;
    await concurrentRelease;
    vi.useRealTimers();
    expect(attempts).toBe(2);
    await expectCustody(false);
  });

  it.each(["same", "different"])(
    "admits another worktree in the %s database without waiting for unrelated cleanup",
    async (database) => {
      const lease = await acquire();
      const unlock = gitLock.unlockWorktree;
      let failUnlock = true;
      failUnlockWhile(() => failUnlock);
      await expect(lease.release()).rejects.toThrow("cleanup did not settle");
      failUnlock = false;

      const otherEnv =
        database === "same" ? env : { ...env, OPENCLAW_STATE_DIR: path.join(root, "other-state") };
      const other = await new ManagedWorktreeService({ env: otherEnv }).create({
        repoRoot: repo,
        name: "other-state-run",
        baseRef: "HEAD",
        ownerKind: "session",
        ownerId: "agent:main:other-state-run",
      });
      const cleanupStarted = createDeferred();
      const unblockCleanup = createDeferred();
      vi.spyOn(gitLock, "unlockWorktree").mockImplementation(async (record) => {
        if (record.path === created.path) {
          cleanupStarted.resolve();
          await unblockCleanup.promise;
        }
        await unlock(record);
      });
      const admissionStarted = createDeferred();
      const admit = runLeaseStore.admitWorktreeRunLeaseRowAsync;
      vi.spyOn(runLeaseStore, "admitWorktreeRunLeaseRowAsync").mockImplementation((...args) => {
        if (args[1].worktreeId === other.id) {
          admissionStarted.resolve();
        }
        return admit(...args);
      });
      const next = acquireWorktreeRunLease(other.id, { env: otherEnv });
      let nextLease: Awaited<typeof next> | undefined;
      try {
        const first = await Promise.race([
          admissionStarted.promise.then(() => "admitted"),
          cleanupStarted.promise.then(() => "unrelated cleanup"),
        ]);
        expect(first).toBe("admitted");
        nextLease = await next;
        expect(hasLiveWorktreeRunLease(otherEnv, other.id)).toBe(true);
      } finally {
        unblockCleanup.resolve();
        nextLease ??= await next;
        await nextLease.release();
        await runLeaseTesting.drainPendingCleanupsForTest();
      }
      expect(await lock()).toEqual({ kind: "none" });
    },
  );

  it.each(["same", "different"])(
    "joins serialized retries on the cleanup owner before closing the %s database",
    async (database) => {
      const otherEnv =
        database === "same" ? env : { ...env, OPENCLAW_STATE_DIR: path.join(root, "other-state") };
      const other = await new ManagedWorktreeService({ env: otherEnv }).create({
        repoRoot: repo,
        name: "other-cleanup-owner",
        baseRef: "HEAD",
        ownerKind: "session",
        ownerId: "agent:main:other-cleanup-owner",
      });
      const lease = await acquire();
      let failing = true;
      let active = 0;
      let peak = 0;
      let otherAdmitted = false;
      const unblock = createDeferred();
      const release = runLeaseStore.releaseWorktreeRunLeaseRowAsync;
      vi.spyOn(runLeaseStore, "releaseWorktreeRunLeaseRowAsync").mockImplementation(
        async (...args) => {
          if (args[1] !== created.id) {
            return release(...args);
          }
          if (failing) {
            throw new Error("Synthetic temporary release refusal");
          }
          active += 1;
          peak = Math.max(peak, active);
          try {
            return await release(...args);
          } finally {
            active -= 1;
          }
        },
      );
      const admit = runLeaseStore.admitWorktreeRunLeaseRowAsync;
      vi.spyOn(runLeaseStore, "admitWorktreeRunLeaseRowAsync").mockImplementation((...args) => {
        if (args[1].worktreeId === other.id) {
          otherAdmitted = true;
        }
        return admit(...args);
      });
      const unlock = gitLock.unlockWorktree;
      vi.spyOn(gitLock, "unlockWorktree").mockImplementation(async (record, options) => {
        if (record.path === created.path && otherAdmitted) {
          await unblock.promise;
        }
        await unlock(record, options);
      });
      await expect(lease.release()).rejects.toThrow("cleanup did not settle");
      failing = false;
      const acquisitions = Array.from({ length: 3 }, () =>
        acquireWorktreeRunLease(other.id, { env: otherEnv }),
      );
      try {
        const leases = await Promise.all(acquisitions);
        await Promise.all(leases.map((entry) => entry.release()));
        const closing = prepareWorktreeRunEndClose();
        closing.beginClose();
        const outcome = closing.drain().then(
          () => "closed",
          () => "unsettled",
        );
        unblock.resolve();
        expect(await outcome).toBe("closed");
        expect(peak).toBe(1);
        await expectCustody(false);
      } finally {
        unblock.resolve();
        for (const result of await Promise.allSettled(acquisitions)) {
          if (result.status === "fulfilled") {
            await result.value.release();
          }
        }
        const cleanupOwner = prepareWorktreeRunEndClose();
        await runLeaseTesting.drainPendingCleanupsForTest();
        cleanupOwner.beginClose();
        await cleanupOwner.drain();
      }
    },
  );

  it("retries unrelated cleanup when accepted work reaches admission after close begins", async () => {
    const other = await service.create({
      repoRoot: repo,
      name: "accepted-before-close",
      baseRef: "HEAD",
      ownerKind: "session",
      ownerId: "agent:main:accepted-before-close",
    });
    const lease = await acquire();
    let failing = true;
    failUnlockWhile(() => failing);
    await expect(lease.release()).rejects.toThrow("cleanup did not settle");
    failing = false;
    const started = createDeferred();
    const resume = createDeferred();
    const accepted = withWorktreeRunEnd(env, async () => {
      started.resolve();
      await resume.promise;
      const next = await acquireWorktreeRunLease(other.id, { env });
      await next.release();
    });
    await started.promise;
    const closing = prepareWorktreeRunEndClose();
    closing.beginClose();
    try {
      resume.resolve();
      await accepted;
      await expect(closing.drain()).resolves.toBeUndefined();
      await expectCustody(false);
    } finally {
      resume.resolve();
      await accepted;
      const cleanupOwner = prepareWorktreeRunEndClose();
      await runLeaseTesting.drainPendingCleanupsForTest();
      cleanupOwner.beginClose();
      await cleanupOwner.drain();
    }
  });

  it.each(["retryable", "unknown"] as const)(
    "retains %s release custody during lifecycle cleanup",
    async (kind) => {
      const lease = await acquire();
      const unknown = kind === "unknown";
      const failure = unknown
        ? new SqliteWorkerError("Synthetic release settlement was lost", "outcome-unknown")
        : new Error("simulated state database failure");
      let fail = true;
      const releaseRow = vi
        .spyOn(runLeaseStore, "releaseWorktreeRunLeaseRowAsync")
        .mockImplementation(async (rowEnv, id, token) => {
          if (fail) {
            throw failure;
          }
          releaseWorktreeRunLeaseRow(rowEnv, id, token);
        });
      try {
        vi.useFakeTimers({ toFake: ["setTimeout"] });
        const rejected = expect(lease.release()).rejects;
        const release = unknown
          ? rejected.toBe(failure)
          : rejected.toThrow("cleanup did not settle");
        await vi.advanceTimersByTimeAsync(75);
        await release;
        vi.useRealTimers();
        if (unknown) {
          await runLeaseTesting.drainPendingCleanupsForTest();
          await expect(lease.release()).rejects.toBe(failure);
          expect(releaseRow).toHaveBeenCalledOnce();
        } else {
          await expect(claim()).rejects.toThrow("worktree is busy");
        }
        await expectCustody(true);
        vi.stubEnv("OPENCLAW_STATE_DIR", env.OPENCLAW_STATE_DIR);
        const closing = prepareWorktreeRunEndClose();
        closing.beginClose();
        await expect(closing.drain()).rejects.toThrow("cleanup remains unsettled");
        if (!unknown) {
          expect(openOpenClawStateDatabase({ env }).db.isOpen).toBe(true);
          fail = false;
          await runLeaseTesting.drainPendingCleanupsForTest();
          await expectCustody(false);
          const successor = prepareWorktreeRunEndClose();
          await expect(claim()).resolves.toBeUndefined();
          successor.beginClose();
          await successor.drain();
        }
      } finally {
        if (unknown) {
          runLeaseTesting.resetForTest();
        }
      }
    },
  );

  it.each(["unlock", "registry read"])(
    "retains the Git guard when %s fails, releasing it on a lifecycle retry",
    async (failure) => {
      const lease = await acquire();

      let fail = true;
      if (failure === "unlock") {
        failUnlockWhile(() => fail);
      } else {
        const readWorktree = registryRead.readRegistryWorktree;
        vi.spyOn(registryRead, "readRegistryWorktree").mockImplementation(async (...args) => {
          if (fail) {
            throw new Error("simulated registry read failure");
          }
          return readWorktree(...args);
        });
      }

      await expect(lease.release()).rejects.toThrow("cleanup did not settle");
      expect(live()).toBe(false);
      expect(await lock()).toEqual({ kind: "live", pid: process.pid });

      fail = false;
      await runLeaseTesting.drainPendingCleanupsForTest();
      expect(await lock()).toEqual({ kind: "none" });
    },
  );

  it("does not let a failed cleanup unlock a newer holder generation", async () => {
    const first = await acquire();

    let failUnlock = true;
    failUnlockWhile(() => failUnlock);

    await expect(first.release()).rejects.toThrow("cleanup did not settle");
    expect(await lock()).toEqual({ kind: "live", pid: process.pid });

    const second = await acquire();
    failUnlock = false;
    await runLeaseTesting.drainPendingCleanupsForTest();
    expect(await lock()).toEqual({ kind: "live", pid: process.pid });

    await second.release();
    expect(await lock()).toEqual({ kind: "none" });
  });

  it("fails closed when a session's authoritative worktree binding is removed", async () => {
    await service.remove({
      id: created.id,
      reason: "manual-delete",
      allowSnapshotLoss: true,
    });

    await expect(
      resolveWorktreeForPath({
        sessionEntry: { worktree: { id: created.id } },
        candidatePaths: [],
      }),
    ).rejects.toThrow("managed worktree was removed");
  });

  it("does not let a superseded remover clear a newer removal claim", async () => {
    await claimWorktreeRemovalRow(env, {
      worktreeId: created.id,
      token: "remover-a",
      pid: 2_147_483_647,
      startTime: null,
      now: 1,
    });
    await claim("remover-b");

    await abortWorktreeRemoval(env, created.id, "remover-a");
    await expect(acquire()).rejects.toThrow(
      `managed worktree removal is in progress: ${created.path}`,
    );
    await abortWorktreeRemoval(env, created.id, "remover-b");
    const lease = await acquire();
    await lease.release();
  });
});
