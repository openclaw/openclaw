import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import * as diagnostics from "../../infra/diagnostic-events.js";
import * as gitWorker from "../../infra/git-worker.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import {
  type WorktreeAllocationGuard,
  withWorktreeAllocationLease,
  withWorktreeMutationLease,
} from "./allocation.js";
import * as checkout from "./checkout-materialize.js";
import { evictManagedWorktree } from "./eviction.js";
import { requireGit, runGitBuffered, runGitBytes } from "./git.js";
import { readPendingWorktrees, readWorktreeSlotCount } from "./pending-slots.js";
import * as registryReads from "./registry-read.js";
import { updateRegistryWorktree } from "./registry.js";
import { getRegistryWorktree } from "./registry.test-support.js";
import { resolveRepository } from "./repository-paths.js";
import { worktreeRunLeaseScope } from "./run-lease-owner.js";
import * as runLease from "./run-lease.js";
import { acquireWorktreeRunLease } from "./run-lease.js";
import { testing as runLeaseTesting } from "./run-lease.test-support.js";
import { ManagedWorktreeService, type ManagedWorktreeRecord } from "./service.js";
import {
  materializeManagedWorktreeFixtures as materialize,
  useManagedWorktreeTestRepository,
} from "./service.test-support.js";
import * as snapshotHost from "./snapshot-host.js";
import { interceptWorktreeWorkerOperation } from "./worker-operation.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(async () => {
    vi.restoreAllMocks();
    clearRuntimeConfigSnapshot();
    runLeaseTesting.resetForTest();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    cleanup();
  });
});

describe("managed worktree cap eviction", () => {
  const initializeRepository = useManagedWorktreeTestRepository();
  let root: string;
  let repoRoot: string;
  let env: NodeJS.ProcessEnv;
  let service: ManagedWorktreeService;
  let repository: Awaited<ReturnType<typeof resolveRepository>> | undefined;
  const config = { worktreeMaxCount: 1, worktreeAcceleration: false };
  const getConfig = () => config;

  beforeEach(async () => {
    config.worktreeMaxCount = 1;
    repository = undefined;
    root = tempDirs.make("openclaw-worktree-eviction-");
    repoRoot = await initializeRepository(root);
    env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
    service = new ManagedWorktreeService({ env, getConfig });
  });

  async function createFixture(
    name: string,
    options: Partial<Pick<ManagedWorktreeRecord, "ownerKind" | "ownerId">> = {},
  ) {
    repository ??= await resolveRepository(repoRoot);
    const [record] = await fixtures([name], {
      repoFingerprint: repository.fingerprint,
      now: Date.now(),
      ...options,
    });
    return record!;
  }

  const create = (name: string, source = repoRoot, target = service) =>
    target.create({ repoRoot: source, name, baseRef: "HEAD" });
  const fixtures = (names: string[], options: Partial<Parameters<typeof materialize>[0]> = {}) =>
    materialize({ env, repoRoot, stateDir: env.OPENCLAW_STATE_DIR!, names, now: 1, ...options });
  const read = (directory: string, file = "README.md") =>
    fs.readFile(path.join(directory, file), "utf8");
  const absent = (directory: string) =>
    expect(fs.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  const git = (...args: string[]) => requireGit(repoRoot, args);
  const registry = (id: string) => getRegistryWorktree(env, id);
  const liveRecords = async (target = service) =>
    (await target.listRegistryRecords()).filter((record) => record.removedAt === undefined);
  const liveIds = async (target = service) =>
    (await liveRecords(target)).map((record) => record.id);
  const leases = (id: string) =>
    openOpenClawStateDatabase({ env })
      .db.prepare("SELECT lease_key FROM state_leases WHERE scope = ?")
      .all(worktreeRunLeaseScope(id));
  const evict = (record: ManagedWorktreeRecord, guard: WorktreeAllocationGuard) =>
    evictManagedWorktree({ env, record, guard, reason: "idle-age", getConfig });
  it("preserves nested repositories at capacity and stops automatic snapshot retries", async () => {
    const record = await createFixture("preserved-capacity");
    const nested = path.join(record.path, "nested");
    await fs.mkdir(nested);
    await requireGit(nested, ["init", "-b", "main"]);
    await fs.writeFile(path.join(nested, "valuable.txt"), "inner work\n");
    await expect(create("overflow")).rejects.toThrow("cap 1 reached");
    expect(registry(record.id)?.gcRetry).toMatchObject({
      stage: "nested-repository",
      retryAt: null,
      attempts: 1,
    });
    await expect(create("overflow")).rejects.toThrow("cap 1 reached");
    expect(registry(record.id)?.gcRetry?.attempts).toBe(1);
    expect(await read(nested, "valuable.txt")).toBe("inner work\n");
    const recovered = path.join(root, "operator-recovered-inner");
    await fs.rename(nested, recovered);
    config.worktreeMaxCount = 2;
    const active = await create("active-other");
    const lease = await acquireWorktreeRunLease(active.id, { env });
    config.worktreeMaxCount = 1;
    try {
      expect((await service.gc()).removed).toEqual([]);
      expect(registry(record.id)?.gcRetry?.attempts).toBe(1);
      expect(await service.gc({ retryDeferred: true })).toMatchObject({
        removed: [record.id],
        limitsSatisfied: true,
      });
    } finally {
      await lease.release();
    }
    config.worktreeMaxCount = 2;
    expect(await read((await service.restore({ id: record.id })).path)).toBe("base\n");
    expect(await read(recovered, "valuable.txt")).toBe("inner work\n");
  });
  async function removeExact(record: ManagedWorktreeRecord, target = service, unsaved?: string) {
    const head = await requireGit(record.path, ["rev-parse", "HEAD"]);
    await requireGit(record.path, ["checkout", "--detach", "HEAD"]);
    if (unsaved) {
      await fs.writeFile(path.join(record.path, "unsaved.txt"), unsaved);
    }
    const indexPath = await requireGit(record.path, ["rev-parse", "--git-path", "index"]);
    const index = path.resolve(record.path, indexPath);
    const indexSha256 = createHash("sha256")
      .update(await fs.readFile(index))
      .digest("hex");
    const { ownerKind, ownerId, createdAt, lastActiveAt } = record;
    const ownership = { ownerKind, ownerId, createdAt, lastActiveAt };
    return target.remove({
      id: record.id,
      reason: "exact fixture",
      exactState: {
        ...ownership,
        head,
        branchHead: head,
        indexSha256,
      },
    });
  }

  it("admits a new checkout while capacity eviction is snapshotting another checkout", async ({
    signal,
  }) => {
    await createFixture("slow-victim");
    config.worktreeMaxCount = 0;
    const entered = createDeferred();
    const release = createDeferred();
    const capture = snapshotHost.captureManagedWorktreeSnapshot;
    vi.spyOn(snapshotHost, "captureManagedWorktreeSnapshot").mockImplementationOnce(
      async (input) => {
        entered.resolve();
        await release.promise;
        return capture(input);
      },
    );
    const collecting = service.gc({ signal });
    try {
      await withinTest(entered.promise, signal);
      // Capacity is now available; the unrelated snapshot must not retain allocation custody.
      config.worktreeMaxCount = 3;
      const created = await service.create({
        repoRoot,
        name: "concurrent",
        baseRef: "HEAD",
        signal,
        waitBudget: { remainingMs: 0 },
      });
      expect(await read(created.path)).toBe("base\n");
    } finally {
      release.resolve();
      await collecting;
    }
  });

  it("preserves the victim and refuses capacity when snapshot hydration fails", async () => {
    const victim = await createFixture("unhydrated");
    await fs.writeFile(path.join(victim.path, "unsaved.txt"), "retain these bytes\n");
    vi.spyOn(snapshotHost, "captureManagedWorktreeSnapshot").mockRejectedValue(
      new Error("object hydration failed"),
    );
    await expect(create("refused")).rejects.toThrow(/cap 1 reached/);
    expect(await liveIds()).toEqual([victim.id]);
    expect(await read(victim.path, "unsaved.txt")).toBe("retain these bytes\n");
    expect(leases(victim.id)).toEqual([]);
  });

  it("bounds a failing eviction pass and resumes at the next victim on a new create", async () => {
    config.worktreeMaxCount = 9;
    const victims = await fixtures(Array.from({ length: 9 }, (_, index) => `failing-${index}`));
    const capture = snapshotHost.captureManagedWorktreeSnapshot;
    const snapshot = vi
      .spyOn(snapshotHost, "captureManagedWorktreeSnapshot")
      .mockRejectedValue(new Error("object hydration failed"));
    await expect(create("refused")).rejects.toThrow(/cap 9 reached/);
    // Each refused victim costs a snapshot attempt; a create must not walk the whole fleet.
    const attempts = snapshot.mock.calls.length;
    expect(attempts).toBeLessThan(victims.length);
    expect((await liveIds()).toSorted()).toEqual(victims.map(({ id }) => id).toSorted());
    const healthyId = victims[attempts]!.id;
    snapshot.mockImplementationOnce(capture);
    await create("retry", repoRoot, new ManagedWorktreeService({ env, getConfig }));
    expect(snapshot).toHaveBeenCalledTimes(attempts + 1);
    expect(registry(healthyId)?.removedAt).toEqual(expect.any(Number));
  });

  it("refuses a victim whose activity generation changed after selection", async () => {
    const victim = await createFixture("reused");
    await updateRegistryWorktree(env, victim.id, { lastActiveAt: victim.lastActiveAt + 1 });
    await expect(
      withWorktreeMutationLease({ env, id: victim.id }, (guard) => evict(victim, guard)),
    ).rejects.toThrow(/binding changed/);
    expect(await liveIds()).toEqual([victim.id]);
    expect(await read(victim.path)).toBe("base\n");
  });

  it("counts a paused restore once while admitting an unrelated creation", async ({ signal }) => {
    const victim = await createFixture("restore-pending");
    await service.remove({ id: victim.id, reason: "fixture" });
    config.worktreeMaxCount = 2;
    const entered = createDeferred();
    const release = createDeferred();
    const materializeCheckout = checkout.materializeManagedWorktree;
    vi.spyOn(checkout, "materializeManagedWorktree").mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return materializeCheckout(...args);
    });
    const restoring = service.restore({ id: victim.id, signal });
    try {
      await withinTest(entered.promise, signal);
      expect(await readWorktreeSlotCount(env)).toBe(1);
      const other = await service.create({
        repoRoot,
        name: "beside-restore",
        baseRef: "HEAD",
        signal,
        waitBudget: { remainingMs: 0 },
      });
      const lease = await acquireWorktreeRunLease(other.id, { env });
      try {
        await expect(
          service.create({
            repoRoot,
            name: "overflow",
            baseRef: "HEAD",
            signal,
            waitBudget: { remainingMs: 0 },
          }),
        ).rejects.toThrow(/timed out/);
        expect(await readWorktreeSlotCount(env)).toBe(2);
        release.resolve();
        await restoring;
        expect(await readWorktreeSlotCount(env)).toBe(2);
        expect((await liveIds()).toSorted()).toEqual([victim.id, other.id].toSorted());
      } finally {
        await lease.release();
      }
    } finally {
      release.resolve();
      await restoring;
    }
  });

  it.each(["claim", "snapshot"] as const)(
    "retains uncertain %s custody after caller cancellation",
    async (stage) => {
      const record = await createFixture("uncertain");
      const primary = new SqliteWorkerError("unknown settlement", "outcome-unknown");
      const cancellation = new AbortController();
      const claim = runLease.claimWorktreeRemoval;
      let unsettled = false;
      vi.spyOn(runLease, "claimWorktreeRemoval").mockImplementation(async (...args) => {
        await claim(...args);
        if (stage === "claim") {
          unsettled = true;
          cancellation.abort(new Error("caller canceled after the claim"));
        }
      });
      const releaseSpy = vi.spyOn(runLease, "abortWorktreeRemoval");
      if (stage === "snapshot") {
        vi.spyOn(snapshotHost, "captureManagedWorktreeSnapshot").mockImplementation(async () => {
          cancellation.abort(new Error("caller canceled during the uncertain snapshot"));
          throw primary;
        });
      }
      const failure: unknown = await withWorktreeAllocationLease(
        { env, signal: cancellation.signal },
        (guard) =>
          evict(record, {
            ...guard,
            commitGuard: () => {
              if (unsettled) {
                throw primary;
              }
              guard.commitGuard();
            },
          }),
      ).catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: "outcome-unknown" });
      expect(collectNestedErrorCandidates(failure)).toEqual(expect.arrayContaining([primary]));
      expect(releaseSpy).not.toHaveBeenCalled();
      await expect(acquireWorktreeRunLease(record.id, { env })).rejects.toThrow(/remov/);
      expect(registry(record.id)?.removedAt).toBeUndefined();
      expect(await read(record.path)).toBe("base\n");
    },
  );

  it("settles an admitted purge before releasing custody after caller cancellation", async () => {
    const record = await createFixture("cancel-after-admission");
    const cancellation = new AbortController();
    const execute = gitWorker.runGitWorkerOperation;
    vi.spyOn(gitWorker, "runGitWorkerOperation").mockImplementation((command, options) =>
      execute(command, {
        ...options,
        onEffect: async (effect, context) => {
          const result = await options?.onEffect?.(effect, context);
          if (
            command.type === "worktree.eviction-purge" &&
            effect.type === "worktree.eviction-admit"
          ) {
            cancellation.abort(new Error("caller canceled after purge admission"));
          }
          return result;
        },
      }),
    );
    await expect(
      withWorktreeAllocationLease({ env, signal: cancellation.signal }, (guard) =>
        evict(record, guard),
      ),
    ).rejects.toMatchObject({ code: "OPENCLAW_STATE_LEASE_ABORTED" });
    expect(cancellation.signal.aborted).toBe(true);
    expect(registry(record.id)?.removedAt).toEqual(expect.any(Number));
    await expect(fs.stat(record.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(leases(record.id)).toEqual([]);
  });

  it("refuses a new dependency claim when any earlier eviction claim was lost", async () => {
    const [victim, earlier, next] = await fixtures(["batch-victim", "batch-earlier", "batch-next"]);
    const token = "synthetic-eviction-batch";
    await withWorktreeAllocationLease({ env }, async (guard) => {
      const authority = guard.workerAuthority;
      const claim = (worktreeId: string) =>
        runLease.claimWorktreeRemoval(env, { worktreeId, token, workerAuthority: authority });
      await claim(victim!.id);
      await claim(earlier!.id);
      try {
        await runLease.abortWorktreeRemoval(env, earlier!.id, token);
        await expect(
          runLease.claimWorktreeRemoval(env, {
            worktreeId: next!.id,
            token,
            workerAuthority: {
              ...authority,
              predicates: [{ kind: "removal-claims", ids: [victim!.id, earlier!.id], token }],
            },
          }),
        ).rejects.toThrow("Worktree removal claim changed");
        expect(leases(next!.id)).toEqual([]);
      } finally {
        await runLease.abortWorktreeRemoval(env, victim!.id, token);
      }
    });
  });

  it("keeps a managed source live until its ignored provisioning is safe from eviction", async () => {
    await fs.writeFile(path.join(repoRoot, ".gitignore"), "settings.local\n");
    await fs.writeFile(path.join(repoRoot, ".worktreeinclude"), "settings.local\n");
    await git("add", ".gitignore", ".worktreeinclude");
    await git("commit", "-m", "synthetic provisioning");
    await fs.writeFile(path.join(repoRoot, "settings.local"), "source baseline\n");
    const first = await create("source");
    await fs.writeFile(path.join(first.path, "settings.local"), "unique synthetic source bytes\n");
    await fs.writeFile(path.join(first.path, "README.md"), "unsaved source edit\n");
    const original = registry(first.id);
    const emitPhase = vi.fn();
    vi.spyOn(diagnostics, "createQueuedDiagnosticPhaseEmitter").mockReturnValue(emitPhase);
    await expect(create("copy", first.path)).rejects.toThrow(/cap 1.*live owners/);
    expect(emitPhase).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "worktree.preparation",
        details: expect.objectContaining({
          errorPhase: "capacityReclamation",
          capacityReclamation: expect.any(Number),
        }),
      }),
    );
    expect(registry(first.id)).toEqual(original);
    expect(await read(first.path)).toBe("unsaved source edit\n");
    expect(await read(first.path, "settings.local")).toBe("unique synthetic source bytes\n");
    config.worktreeMaxCount = 2;
    const copied = await create("copy", first.path);
    expect(await read(copied.path, "settings.local")).toBe("unique synthetic source bytes\n");
    expect(registry(first.id)).toEqual(original);
  });

  it("evicts the oldest idle checkout while real Git ranking holds the maintenance worker", async ({
    signal,
  }) => {
    config.worktreeMaxCount = 6;
    const records = await fixtures(Array.from({ length: 6 }, (_, index) => `rank-0${index}`));
    await requireGit(records.at(-1)!.path, ["checkout", "--detach", "HEAD"]);
    const head = await git("rev-parse", "HEAD");
    const entered = createDeferred();
    const release = createDeferred();
    const { id: victimId, branch } = records[0]!;
    // Hold the real maintenance worker at its native Git reply, not at the host
    // wrapper: routing the scan, snapshot, or purge to it would now block create.
    const ranking = gitWorker.runGitWorkerOperation(
      {
        type: "worktree.eviction-classify",
        input: { records: [{ id: victimId, repoRoot, branch, head, defaultHead: head }] },
      },
      {
        signal,
        git: {
          text: async (...args) => {
            const result = await runGitBytes(...args);
            entered.resolve();
            await release.promise;
            return result;
          },
          buffered: runGitBuffered,
        },
      },
    );
    const rankingResult = Promise.allSettled([ranking]);
    let creation: Promise<ManagedWorktreeRecord> | undefined;
    let created: ManagedWorktreeRecord;
    try {
      await withinTest(entered.promise, signal);
      creation = service.create({ repoRoot, name: "at-cap", baseRef: "HEAD", signal });
      created = await withinTest(creation, signal);
    } finally {
      release.resolve();
      await Promise.allSettled([rankingResult, creation]);
    }
    expect(await ranking).toEqual([{ id: victimId, reason: "merged" }]);
    const survivors = [...records.slice(1), created];
    const current = await service.listRegistryRecords();
    const active = current.filter((record) => record.removedAt === undefined).map(({ id }) => id);
    const removed = current.filter(({ removedAt }) => removedAt !== undefined).map(({ id }) => id);
    expect(active.toSorted()).toEqual(survivors.map(({ id }) => id).toSorted());
    expect(removed).toEqual([victimId]);
    await absent(records[0]!.path);
    for (const record of survivors) {
      expect(await read(record.path)).toBe("base\n");
    }
  });

  it("provisions an unrelated reserved checkout while a native admission purge is held", async ({
    signal,
  }) => {
    const [first, second] = await fixtures(["first-victim", "second-victim"]);
    config.worktreeMaxCount = 2;
    const otherRepo = await initializeRepository(path.join(root, "other"));
    const provision = createDeferred();
    const releaseProvision = createDeferred();
    const purge = createDeferred();
    const releasePurge = createDeferred();
    const execute = gitWorker.runGitWorkerOperation;
    vi.spyOn(gitWorker, "runGitWorkerOperation").mockImplementation(async (command, options) => {
      if (
        command.type === "worktree.provisioning-inspection" &&
        command.input.sourceRoot === otherRepo
      ) {
        provision.resolve();
        await releaseProvision.promise;
      }
      if (command.type === "worktree.eviction-purge" && command.input.record.id === second!.id) {
        return execute(command, {
          ...options,
          git: {
            buffered: runGitBuffered,
            text: async (...args) => {
              if (args[1][0] === "worktree" && args[1][1] === "remove") {
                purge.resolve();
                await releasePurge.promise;
              }
              return runGitBytes(...args);
            },
          },
        });
      }
      return execute(command, options);
    });
    const reserved = service.create({
      repoRoot: otherRepo,
      name: "reserved",
      baseRef: "HEAD",
      signal,
    });
    let atCap: Promise<ManagedWorktreeRecord> | undefined;
    try {
      await withinTest(provision.promise, signal);
      expect((await readPendingWorktrees(env)).map(({ record }) => record.name)).toEqual([
        "reserved",
      ]);
      expect(registry(first!.id)?.removedAt).toEqual(expect.any(Number));
      atCap = service.create({ repoRoot, name: "at-cap", baseRef: "HEAD", signal });
      await withinTest(purge.promise, signal);
      releaseProvision.resolve();
      const created = await withinTest(reserved, signal);
      expect(await read(created.path)).toBe("base\n");
      expect(registry(created.id)?.removedAt).toBeUndefined();
      expect(await read(second!.path)).toBe("base\n");
      expect(await readWorktreeSlotCount(env)).toBe(2);
      releasePurge.resolve();
      expect(await read((await atCap).path)).toBe("base\n");
      await absent(second!.path);
    } finally {
      releaseProvision.resolve();
      releasePurge.resolve();
      await Promise.allSettled([reserved, atCap]);
    }
  });

  it("uses the current runtime cap when no configuration getter is injected", async () => {
    const first = await createFixture("first");
    const runtimeService = new ManagedWorktreeService({ env });
    setRuntimeConfigSnapshot({ worktreeMaxCount: 1 });
    const second = await create("second", repoRoot, runtimeService);
    expect(registry(first.id)?.removedAt).toEqual(expect.any(Number));
    setRuntimeConfigSnapshot({ worktreeMaxCount: 2 });
    const third = await create("third", repoRoot, runtimeService);
    expect((await liveIds(runtimeService)).toSorted()).toEqual([second.id, third.id].toSorted());
  });

  it("keeps a retained exact source and its live ancestor when restoration needs another slot", async () => {
    config.worktreeMaxCount = 2;
    const outer = await create("outer");
    const nested = new ManagedWorktreeService({
      env,
      getConfig: () => ({ ...config, worktreeRoot: path.join(outer.path, "children") }),
    });
    const child = await create("retained-child", repoRoot, nested);
    const retired = await removeExact(child, nested, "retained child bytes\n");
    const original = registry(outer.id);
    config.worktreeMaxCount = 1;
    await expect(nested.restore({ id: child.id })).rejects.toThrow(/cap 1.*live owners/);
    expect(registry(outer.id)).toEqual(original);
    expect(registry(child.id)?.removedAt).toEqual(expect.any(Number));
    expect(await read(retired.recoveryPath!, "unsaved.txt")).toBe("retained child bytes\n");
    config.worktreeMaxCount = 2;
    const restored = await nested.restore({ id: child.id });
    expect(await read(restored.path, "unsaved.txt")).toBe("retained child bytes\n");
    expect(registry(outer.id)).toEqual(original);
  });

  it("keeps the global cap across publication during eviction planning", async ({ signal }) => {
    const otherRepo = await initializeRepository(path.join(root, "other"));
    const otherService = new ManagedWorktreeService({ env, getConfig });
    const publishing = createDeferred();
    const published = createDeferred();
    const release = createDeferred();
    let held = false;
    const transport = interceptWorktreeWorkerOperation((execute) => async (command, options) => {
      if (command.type === "worktrees.insert" && !held) {
        held = true;
        publishing.resolve();
        await release.promise;
        const result = await execute(command, options);
        published.resolve();
        return result;
      }
      return execute(command, options);
    });
    const first = service.create({ repoRoot, name: "first", baseRef: "HEAD", signal });
    const creations = [first];
    let planning = false;
    const readLeaseScopes = registryReads.readLiveWorktreeRunLeaseScopes;
    vi.spyOn(registryReads, "readLiveWorktreeRunLeaseScopes").mockImplementation(
      async (...args) => {
        const scopes = await readLeaseScopes(...args);
        planning = true;
        return scopes;
      },
    );
    const readRegistry = registryReads.readRegistryWorktrees;
    let publishedDuringPlanning = false;
    vi.spyOn(registryReads, "readRegistryWorktrees").mockImplementation(async (...args) => {
      const records = await readRegistry(...args);
      if (planning && args[1]?.liveOnly && records.length === 0 && !publishedDuringPlanning) {
        publishedDuringPlanning = true;
        release.resolve();
        await published.promise;
      }
      return records;
    });
    let created: Awaited<typeof first>[];
    try {
      await withinTest(publishing.promise, signal);
      creations.push(
        otherService.create({ repoRoot: otherRepo, name: "second", baseRef: "HEAD", signal }),
      );
      created = await Promise.all(creations);
      expect(publishedDuringPlanning).toBe(true);
    } finally {
      release.resolve();
      await Promise.allSettled(creations);
      transport.mockRestore();
    }
    const records = await service.listRegistryRecords();
    const active = records.filter((record) => record.removedAt === undefined);
    expect(active).toHaveLength(1);
    expect(records.filter((record) => record.removedAt !== undefined)).toHaveLength(1);
    expect(created.map((record) => record.id).toSorted()).toEqual(
      records.map((record) => record.id).toSorted(),
    );
    expect(await read(active[0]!.path)).toBe("base\n");
    const retired = records.find((record) => record.removedAt !== undefined)!;
    await absent(retired.path);
  });

  it("snapshots dirty data before purging and restores it while preserving the cap", async () => {
    const dirty = await createFixture("dirty");
    await fs.writeFile(path.join(dirty.path, "README.md"), "unsaved tracked edit\n");
    await fs.writeFile(path.join(dirty.path, "untracked.txt"), "unsaved new file\n");
    const replacement = await create("replacement");
    const archived = registry(dirty.id)!;
    expect(archived.removedAt).toEqual(expect.any(Number));
    expect(archived.snapshotRef).toMatch(/^refs\/openclaw\/snapshots\//);
    await absent(dirty.path);
    expect(await git("show", `${archived.snapshotRef}:untracked.txt`)).toBe("unsaved new file");

    const branch = `refs/heads/${dirty.branch}`;
    const branchHead = await git("rev-parse", branch);
    const restoreCheckout = vi
      .spyOn(checkout, "materializeManagedWorktree")
      .mockRejectedValueOnce(new Error("synthetic restore checkout failure"));
    await expect(service.restore({ id: dirty.id }))
      .rejects.toThrow("synthetic restore checkout failure")
      .finally(() => restoreCheckout.mockRestore());
    expect(await git("rev-parse", branch)).toBe(branchHead);
    await absent(dirty.path);
    const restored = await service.restore({ id: dirty.id });
    expect(await read(restored.path)).toBe("unsaved tracked edit\n");
    expect(await read(restored.path, "untracked.txt")).toBe("unsaved new file\n");
    expect(registry(replacement.id)?.removedAt).toEqual(expect.any(Number));
    expect(await liveIds()).toEqual([dirty.id]);
  });

  it.each([
    ["advanced branch", /Recorded branch moved/],
    ["missing repository", /source repository no longer exists/],
    ["occupied destination", /occupied/],
    ["missing snapshot", /rev-parse|single revision|snapshot/],
    ["retained exact", /occupied|identity/],
    ["fallback exact", /occupied|identity/],
  ] as const)("preserves the full fleet when %s prevents restoration", async (failure, error) => {
    const archived = await createFixture("archived");
    const exact = failure === "retained exact" || failure === "fallback exact";
    const removed = exact
      ? await removeExact(archived)
      : failure !== "advanced branch"
        ? await service.remove({ id: archived.id, reason: "fixture" })
        : undefined;
    if (failure === "fallback exact") {
      await git("worktree", "remove", "--force", "--", removed!.recoveryPath!);
    }
    const live = await create("live");
    await fs.writeFile(path.join(live.path, "README.md"), "unrelated unsaved data\n");
    const liveBefore = registry(live.id);
    const branch = `refs/heads/${archived.branch}`;
    let advanced: string | undefined;
    if (failure === "advanced branch") {
      const parent = await git("rev-parse", branch);
      advanced = await git("commit-tree", `${parent}^{tree}`, "-p", parent, "-m", "advance");
      await git("update-ref", branch, advanced, parent);
    } else if (failure === "missing snapshot") {
      await git("update-ref", "-d", removed!.snapshotRef!);
    } else if (failure === "missing repository") {
      await fs.rename(repoRoot, path.join(root, "unavailable-repository"));
    } else {
      await fs.mkdir(archived.path, { recursive: true });
      await fs.writeFile(path.join(archived.path, "occupied"), "preserve destination\n");
    }
    await expect(
      failure === "missing snapshot" ? create(archived.name) : service.restore({ id: archived.id }),
    ).rejects.toThrow(error);
    if (advanced) {
      expect(await git("rev-parse", branch)).toBe(advanced);
    }
    expect(registry(live.id)).toEqual(liveBefore);
    expect(await read(live.path)).toBe("unrelated unsaved data\n");
    expect(await liveIds()).toEqual([live.id]);
    if (exact) {
      await fs.rm(archived.path, { recursive: true });
      const restored = await service.restore({ id: archived.id });
      expect(await read(restored.path)).toBe("base\n");
      expect(registry(live.id)?.removedAt).toEqual(expect.any(Number));
      expect(await service.restore({ id: archived.id })).toEqual(restored);
      expect(await liveIds()).toEqual([archived.id]);
    }
  });

  it("refuses a create at the cap when the remaining checkout has a live owner", async () => {
    const active = await createFixture("active", {
      ownerKind: "session",
      ownerId: "agent:main:active",
    });
    const lease = await acquireWorktreeRunLease(active.id, { env });
    try {
      await expect(create("refused")).rejects.toThrow(
        /cap 1.*session:agent:main:active.*worktreeMaxCount/,
      );
      expect(registry(active.id)?.removedAt).toBeUndefined();
      expect(await read(active.path)).toBe("base\n");
      expect(await git("branch", "--list", "openclaw/refused")).toBe("");
      expect(await service.listRegistryRecords()).toHaveLength(1);
    } finally {
      await lease.release();
    }
  });
});
