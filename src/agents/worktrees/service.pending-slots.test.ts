import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as backoff from "../../infra/backoff.js";
import * as gitExec from "../../infra/git-exec.js";
import * as gitWorker from "../../infra/git-worker.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import { CommandProcessCleanupError } from "../../process/exec-result.js";
import * as commandExec from "../../process/exec.js";
import {
  registerProjectRegistry,
  selectStoredProjectRegistry,
} from "../../projects/project-registry.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import {
  closeOpenClawStateDatabaseAsync,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import * as stateLease from "../../state/openclaw-state-lease.js";
import { WORKTREE_CREATE_LEASE_SCOPE, WORKTREE_MUTATION_LEASE_SCOPE } from "./capacity-contract.js";
import {
  WorktreeCapacityContentionError,
  WORKTREE_CAPACITY_RESERVATION_SCOPE,
} from "./capacity.js";
import { requireGit } from "./git.js";
import { readPendingWorktrees } from "./pending-slots.js";
import * as registry from "./registry.js";
import { captureWorktreeRunEndContext } from "./run-end-lifecycle.js";
import { createWithWorktreeAllocation } from "./service-preparation.js";
import { ManagedWorktreeService } from "./service.js";
import { useManagedWorktreeTestRepository } from "./service.test-support.js";
import type { ManagedWorktreeRecord } from "./types.js";

describe("managed worktree pending slots", () => {
  const initializeRepository = useManagedWorktreeTestRepository();
  const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
    afterEach(async () => {
      vi.restoreAllMocks();
      await closeOpenClawStateDatabaseAsync();
      cleanup();
    });
  });
  let repoRoot: string;
  let env: NodeJS.ProcessEnv;
  let service: ManagedWorktreeService;
  const config = { worktreeMaxCount: 2, worktreeAcceleration: false };

  beforeEach(async () => {
    config.worktreeMaxCount = 2;
    const root = tempDirs.make("openclaw-worktree-pending-");
    repoRoot = await initializeRepository(root);
    env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
    service = new ManagedWorktreeService({ env, getConfig: () => config });
  });

  function holdMaterialization() {
    const entered = [createDeferred<string>(), createDeferred<string>()];
    const waiting = [...entered];
    const release = createDeferred();
    const execute = gitExec.executeGitCommand;
    vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
      if (args[0] === "read-tree" && args.includes("-u")) {
        waiting.shift()?.resolve(cwd);
        await release.promise;
      }
      return await execute(cwd, args, options);
    });
    return { entered, release };
  }

  function observePendingWait(id: string) {
    const waiting = createDeferred();
    const acquire = stateLease.withOpenClawStateLeaseAsync;
    vi.spyOn(stateLease, "withOpenClawStateLeaseAsync").mockImplementation(
      (options, context, run) => {
        if (options.scope === WORKTREE_MUTATION_LEASE_SCOPE && options.key === id) {
          waiting.resolve();
        }
        return acquire(options, context, run);
      },
    );
    return waiting.promise;
  }

  it("offers a generated name when a requested branch already has a checkout", async () => {
    const branch = "openclaw/occupied";
    const checkout = tempDirs.make("openclaw-occupied-checkout-");
    await requireGit(repoRoot, ["worktree", "add", "-b", branch, checkout, "HEAD"]);
    const tip = await requireGit(repoRoot, ["rev-parse", branch]);
    const readme = path.join(checkout, "README.md");
    await fs.writeFile(readme, "local edit\n");

    await expect(service.create({ repoRoot, name: "occupied", baseRef: "HEAD" })).rejects.toThrow(
      "branch already exists: openclaw/occupied. Choose an unused worktree name or omit the name to generate one.",
    );
    expect(await readPendingWorktrees(env)).toEqual([]);
    const generated = await service.create({ repoRoot, baseRef: "HEAD" });
    expect(generated.branch).not.toBe(branch);
    expect(await requireGit(checkout, ["symbolic-ref", "--short", "HEAD"])).toBe(branch);
    expect(await requireGit(repoRoot, ["rev-parse", branch])).toBe(tip);
    expect(await fs.readFile(readme, "utf8")).toBe("local edit\n");
  });

  it("preserves files that appear before Git can inspect a new registration", async () => {
    const name = "interrupted";
    const branch = `openclaw/${name}`;
    const base = await requireGit(repoRoot, ["rev-parse", "HEAD"]);
    const execute = gitExec.executeGitCommand;
    let checkout: string | undefined;
    using probe = vi
      .spyOn(gitExec, "executeGitCommand")
      .mockImplementation(async (cwd, args, options) => {
        if (path.basename(cwd) === name && args.join(" ") === "rev-parse --git-path .") {
          checkout = cwd;
          await fs.writeFile(path.join(cwd, "untracked.txt"), "keep this edit\n");
          return await execute(cwd, args, {
            ...options,
            env: {
              ...options?.env,
              GIT_CONFIG_GLOBAL: path.join(path.dirname(repoRoot), "empty.gitconfig"),
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
            },
          });
        }
        return await execute(cwd, args, options);
      });
    const create = () =>
      service.create({ repoRoot, name, checkoutCommit: base, ownerKind: "session", ownerId: name });

    const failure = await create().catch((error: unknown) => error);
    expect(failure).toMatchObject({
      message: expect.stringContaining("kept for recovery"),
      cause: expect.objectContaining({ message: expect.stringContaining("dubious ownership") }),
    });
    probe.mockRestore();
    await expect(create()).rejects.toThrow(`branch already exists: ${branch}`);
    expect(await requireGit(repoRoot, ["rev-parse", branch])).toBe(base);
    expect(await readPendingWorktrees(env)).toHaveLength(1);
    expect(await service.listRegistryRecords()).toEqual([]);
    expect(await fs.readFile(path.join(checkout!, "untracked.txt"), "utf8")).toBe(
      "keep this edit\n",
    );
  });

  it("gives concurrent owners with the same title distinct names", async ({ signal }) => {
    const create = (ownerId: string) =>
      service.create({
        repoRoot,
        suggestedName: "release-planning",
        ownerKind: "session",
        ownerId,
        signal,
      });

    const [first, second] = await withinTest(
      Promise.all([create("first"), create("second")]),
      signal,
    );

    expect(first.name).toMatch(/^release-planning-[0-9a-f]{6}$/);
    expect(second.name).toMatch(/^release-planning-[0-9a-f]{6}$/);
    expect(first.name).not.toBe(second.name);
    expect(await service.listRegistryRecords()).toHaveLength(2);
    expect(await readPendingWorktrees(env)).toEqual([]);
  });

  async function holdLease(scope: string, key: string) {
    const entered = createDeferred();
    const release = createDeferred();
    const holder = stateLease.withOpenClawStateLeaseAsync(
      { scope, key, leaseMs: 60_000, waitMs: 0 },
      captureWorktreeRunEndContext(env),
      async () => {
        entered.resolve();
        await release.promise;
      },
    );
    await awaitGateBeforeSettlement(entered.promise, holder, "Holder did not acquire its lease");
    return async () => {
      release.resolve();
      await holder;
    };
  }

  function holdPastProjectDeadline(signal: AbortSignal) {
    const waiting = createDeferred();
    const release = createDeferred();
    const now = performance.now.bind(performance);
    let elapsed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now() + elapsed);
    vi.spyOn(backoff, "sleepWithAbort").mockImplementation(async () => {
      if (!elapsed) {
        elapsed = 31_001;
        return;
      }
      waiting.resolve();
      await withinTest(release.promise, signal);
    });
    return { waiting, release };
  }

  function markPendingOwnerDead(record: ManagedWorktreeRecord) {
    runOpenClawStateWriteTransaction(
      ({ db }) => {
        executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<Pick<DB, "state_leases">>(db)
            .updateTable("state_leases")
            .set((eb) => ({
              payload_json: eb.fn<string>("json_set", [
                eb.ref("payload_json"),
                eb.val("$.owner.pid"),
                eb.val(2_147_483_647),
              ]),
            }))
            .where("scope", "=", "core:managed-worktrees:pending-slots")
            .where("lease_key", "=", record.id),
        );
      },
      { env },
    );
  }

  it("keeps one contention budget when creation retries after another holder settles", async () => {
    const releaseFirst = await holdLease(WORKTREE_CAPACITY_RESERVATION_SCOPE, "first");
    const releaseSecond = await holdLease(WORKTREE_CAPACITY_RESERVATION_SCOPE, "second");
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const run = vi
      .fn()
      .mockRejectedValueOnce(new WorktreeCapacityContentionError("disk reserved", "first"))
      .mockRejectedValue(new WorktreeCapacityContentionError("disk reserved", "second"));
    vi.spyOn(backoff, "sleepWithAbort")
      .mockImplementationOnce(async () => {
        clock += 29 * 60_000;
        await releaseFirst();
      })
      .mockImplementationOnce(async () => {
        clock += 60_001;
      });
    try {
      await expect(createWithWorktreeAllocation({ env }, run, async () => {})).rejects.toThrow(
        /timed out.*openclaw worktrees gc/,
      );
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      await releaseFirst();
      await releaseSecond();
    }
  });

  it.each([30])(
    "publishes after %i minutes of contention and two minutes of preparation",
    async (admissionMinutes) => {
      const release = await holdLease(WORKTREE_CREATE_LEASE_SCOPE, "capacity");
      let clock = 0;
      vi.spyOn(performance, "now").mockImplementation(() => clock);
      vi.spyOn(backoff, "sleepWithAbort").mockImplementationOnce(async () => {
        clock += admissionMinutes * 60_000;
        await release();
      });
      const execute = gitExec.executeGitCommand;
      vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
        const result = await execute(cwd, args, options);
        if (args[0] === "read-tree" && args.includes("-u")) {
          clock += 2 * 60_000;
        }
        return result;
      });
      try {
        const created = await service.create({
          repoRoot,
          name: "slow-preparation",
          baseRef: "HEAD",
        });
        expect(clock).toBe((admissionMinutes + 2) * 60_000);
        expect(await service.listRegistryRecords()).toEqual([created]);
        expect(await readPendingWorktrees(env)).toEqual([]);
        expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
      } finally {
        await release();
      }
    },
  );

  it("keeps Git dependency inspection outside capacity admission", async () => {
    const run = gitWorker.runGitWorkerOperation;
    vi.spyOn(gitWorker, "runGitWorkerOperation").mockImplementation(async (operation, options) => {
      if (operation.type === "worktree.eviction-source") {
        await stateLease.withOpenClawStateLeaseAsync(
          { scope: WORKTREE_CREATE_LEASE_SCOPE, key: "capacity", leaseMs: 60_000, waitMs: 0 },
          captureWorktreeRunEndContext(env),
          async () => {},
        );
      }
      return run(operation, options);
    });
    const created = await service.create({ repoRoot, name: "source-inspection", baseRef: "HEAD" });
    expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
    expect(await readPendingWorktrees(env)).toEqual([]);
  });

  it("keeps Git name discovery outside capacity admission", async ({ signal }) => {
    const entered = createDeferred();
    const release = createDeferred();
    const execute = gitExec.executeGitCommand;
    vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
      if (args[0] === "show-ref" || args[0] === "for-each-ref") {
        entered.resolve();
        await release.promise;
      }
      return execute(cwd, args, options);
    });
    const creating = service.create({ repoRoot, name: "name-discovery", baseRef: "HEAD" });
    try {
      await withinTest(
        awaitGateBeforeSettlement(entered.promise, creating, "Git name discovery did not start"),
        signal,
      );
      await stateLease.withOpenClawStateLeaseAsync(
        { scope: WORKTREE_CREATE_LEASE_SCOPE, key: "capacity", leaseMs: 60_000, waitMs: 0 },
        captureWorktreeRunEndContext(env),
        async () => {},
      );
    } finally {
      release.resolve();
      await Promise.allSettled([creating]);
    }
    const created = await creating;
    expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
    expect(await readPendingWorktrees(env)).toEqual([]);
  });

  it("overlaps materialization after releasing the allocation lease", async ({ signal }) => {
    const held = holdMaterialization();
    const creating = [service.create({ repoRoot, name: "first", baseRef: "HEAD" })];
    try {
      await withinTest(
        awaitGateBeforeSettlement(
          held.entered[0]!.promise,
          creating[0]!,
          "First checkout did not materialize",
        ),
        signal,
      );
      // A zero-wait contender makes the old global lease fail directly, without a timing race.
      await stateLease.withOpenClawStateLeaseAsync(
        { scope: WORKTREE_CREATE_LEASE_SCOPE, key: "capacity", leaseMs: 60_000, waitMs: 0 },
        captureWorktreeRunEndContext(env),
        async () => {},
      );
      creating.push(service.create({ repoRoot, name: "second", baseRef: "HEAD" }));
      await withinTest(
        awaitGateBeforeSettlement(
          held.entered[1]!.promise,
          creating[1]!,
          "Second checkout did not materialize",
        ),
        signal,
      );
      expect(await readPendingWorktrees(env)).toHaveLength(2);
      expect(await service.listRegistryRecords()).toEqual([]);
    } finally {
      held.release.resolve();
      await Promise.allSettled(creating);
    }
    const records = await Promise.all(creating);
    expect(await readPendingWorktrees(env)).toEqual([]);
    expect((await service.listRegistryRecords()).map(({ id }) => id).toSorted()).toEqual(
      records.map(({ id }) => id).toSorted(),
    );
    for (const record of records) {
      expect(await fs.readFile(path.join(record.path, "README.md"), "utf8")).toBe("base\n");
    }
  });

  it("releases allocation while a registered source waits behind Git work", async ({ signal }) => {
    config.worktreeMaxCount = 3;
    const otherRepo = await initializeRepository(tempDirs.make("openclaw-other-project-"));
    const projects = await Promise.all(
      [repoRoot, otherRepo].map((root) => registerProjectRegistry({ path: root }, { env })),
    );
    const selections = await Promise.all(
      [projects[0]!, projects[0]!, projects[1]!].map((project) =>
        selectStoredProjectRegistry(project.id, { env, signal }),
      ),
    );
    const create = (index: number, name: string) => {
      const selected = selections[index]!;
      return service.createWithOutcome({
        repoRoot: selected.project.repoRoot,
        name,
        baseRef: "HEAD",
        ownerKind: "session",
        ownerId: `agent:main:${name}`,
        provisionIgnoredFiles: false,
        signal,
        withSource: selected.withCurrent,
        withRollback: selected.withRollback,
      });
    };
    const held = createDeferred();
    const release = createDeferred();
    const commonDir = await requireGit(repoRoot, ["rev-parse", "--git-common-dir"]);
    const predecessor = gitExec.enqueueGitRefMutation(repoRoot, commonDir, async () => {
      held.resolve();
      await release.promise;
    });
    const operations: Promise<unknown>[] = [predecessor];
    try {
      await withinTest(held.promise, signal);
      const queued = createDeferred();
      const enqueue = gitExec.enqueueGitRefMutation;
      vi.spyOn(gitExec, "enqueueGitRefMutation").mockImplementation((cwd, common, run, abort) => {
        if (cwd === repoRoot) {
          queued.resolve();
        }
        return enqueue(cwd, common, run, abort);
      });
      const first = create(0, "project-first");
      operations.push(first);
      await withinTest(
        awaitGateBeforeSettlement(queued.promise, first, "First creator did not enter Git queue"),
        signal,
      );
      const sourceWaiting = createDeferred();
      const acquire = stateLease.withOpenClawStateLeaseAsync;
      vi.spyOn(stateLease, "withOpenClawStateLeaseAsync").mockImplementation(
        (options, context, run) => {
          if (options.scope === "projects.checkout" && options.key === repoRoot) {
            sourceWaiting.resolve();
          }
          return acquire(options, context, run);
        },
      );
      const second = create(1, "project-second");
      operations.push(second);
      await withinTest(
        awaitGateBeforeSettlement(sourceWaiting.promise, second, "Second creator did not wait"),
        signal,
      );
      const unrelated = create(2, "project-unrelated");
      operations.push(unrelated);
      const completed = await withinTest(
        awaitGateBeforeSettlement(
          unrelated,
          second,
          "Busy project settled before the unrelated repository could finish",
        ),
        signal,
      );
      expect(completed.materialized).toBe(true);
      expect(await service.listRegistryRecords()).toEqual([completed.record]);
      expect((await readPendingWorktrees(env)).map(({ record }) => record.name)).toEqual([
        "project-first",
      ]);
      const continued = holdPastProjectDeadline(signal);
      try {
        await withinTest(
          awaitGateBeforeSettlement(
            continued.waiting.promise,
            second,
            "Accepted registered-source creation settled before the source became available",
          ),
          signal,
        );
      } finally {
        release.resolve();
        continued.release.resolve();
      }
      const results = await Promise.all([first, second, unrelated]);
      expect(new Set(results.map(({ record }) => record.id)).size).toBe(3);
      for (const [index, { record }] of results.entries()) {
        expect(record.ownerId).toBe(`agent:main:${record.name}`);
        expect(record.repoRoot).toBe(index === 2 ? otherRepo : repoRoot);
        expect(await fs.readFile(path.join(record.path, "README.md"), "utf8")).toBe("base\n");
      }
      expect(await readPendingWorktrees(env)).toEqual([]);
      expect(await create(1, "project-second")).toEqual({
        record: results[1]!.record,
        materialized: false,
        sourceRoot: repoRoot,
      });
    } finally {
      release.resolve();
      await Promise.allSettled(operations);
    }
  });

  it.skipIf(process.platform === "win32")(
    "continues publication after source contention without repeating completed setup",
    async ({ signal }) => {
      const script = path.join(repoRoot, ".openclaw", "worktree-setup.sh");
      await fs.mkdir(path.dirname(script));
      await fs.writeFile(
        script,
        '#!/bin/sh\nprintf "setup\\n" >> "$OPENCLAW_WORKTREE_PATH/setup-count"\n',
        {
          mode: 0o755,
        },
      );
      const project = await registerProjectRegistry({ path: repoRoot }, { env });
      const selected = await selectStoredProjectRegistry(project.id, { env, signal });
      expect(selected).toBeDefined();
      const setupCompleted = createDeferred<string>();
      const returnSetup = createDeferred();
      const execute = commandExec.runCommandWithTimeout;
      vi.spyOn(commandExec, "runCommandWithTimeout").mockImplementation(async (argv, options) => {
        const result = await execute(argv, options);
        if (argv[0] === script && typeof options === "object") {
          setupCompleted.resolve(options.cwd!);
          await withinTest(returnSetup.promise, signal);
        }
        return result;
      });
      const params = {
        repoRoot,
        name: "completed-setup",
        baseRef: "HEAD",
        ownerKind: "session" as const,
        ownerId: "agent:main:completed-setup",
        provisionIgnoredFiles: false,
        signal,
        withSource: selected!.withCurrent,
        withRollback: selected!.withRollback,
      };
      const creating = service.createWithOutcome(params);
      const sourceEntered = createDeferred();
      const releaseSource = createDeferred();
      let holder: Promise<void> | undefined;
      let continued: ReturnType<typeof holdPastProjectDeadline> | undefined;
      try {
        const checkout = await withinTest(
          awaitGateBeforeSettlement(setupCompleted.promise, creating, "Setup did not complete"),
          signal,
        );
        holder = selected!.withCurrent(async () => {
          sourceEntered.resolve();
          await withinTest(releaseSource.promise, signal);
        });
        await withinTest(
          awaitGateBeforeSettlement(sourceEntered.promise, holder, "Source holder did not enter"),
          signal,
        );
        continued = holdPastProjectDeadline(signal);
        returnSetup.resolve();
        await withinTest(
          awaitGateBeforeSettlement(
            continued.waiting.promise,
            creating,
            "Completed setup failed instead of waiting to publish",
          ),
          signal,
        );
        expect(await fs.readFile(path.join(checkout, "setup-count"), "utf8")).toBe("setup\n");
        expect(await service.listRegistryRecords()).toEqual([]);
        expect((await readPendingWorktrees(env)).map(({ record }) => record.name)).toEqual([
          "completed-setup",
        ]);
        releaseSource.resolve();
        continued.release.resolve();
        const created = await creating;
        expect(created.materialized).toBe(true);
        expect(created.record.path).toBe(checkout);
        expect(await service.createWithOutcome(params)).toEqual({
          record: created.record,
          materialized: false,
          sourceRoot: repoRoot,
        });
        expect(await fs.readFile(path.join(checkout, "setup-count"), "utf8")).toBe("setup\n");
        expect(await readPendingWorktrees(env)).toEqual([]);
      } finally {
        returnSetup.resolve();
        releaseSource.resolve();
        continued?.release.resolve();
        await Promise.allSettled([creating, ...(holder ? [holder] : [])]);
      }
    },
  );

  it.each(["abort", "deadline"] as const)(
    "settles a registered-source %s without a slot or late creation",
    async (ending) => {
      const project = await registerProjectRegistry({ path: repoRoot }, { env });
      const caller = new AbortController();
      const selected = await selectStoredProjectRegistry(project.id, {
        env,
        signal: caller.signal,
      });
      expect(selected).toBeDefined();
      const entered = createDeferred();
      const release = createDeferred();
      const holder = selected!.withCurrent(async () => {
        entered.resolve();
        await release.promise;
      });
      await entered.promise;
      let clock = 0;
      vi.spyOn(performance, "now").mockImplementation(() => clock);
      vi.spyOn(backoff, "sleepWithAbort").mockImplementation(async () => {
        // The actual acquisition loop must wait with global allocation available.
        await stateLease.withOpenClawStateLeaseAsync(
          { scope: WORKTREE_CREATE_LEASE_SCOPE, key: "capacity", leaseMs: 60_000, waitMs: 0 },
          captureWorktreeRunEndContext(env),
          async () => {},
        );
        if (ending === "abort") {
          caller.abort(new Error("Stop waiting for project"));
        } else {
          clock += 30 * 60_000 + 1;
        }
      });
      try {
        const creating = service.create({
          repoRoot,
          name: "stopped-project",
          baseRef: "HEAD",
          signal: caller.signal,
          withSource: selected!.withCurrent,
          withRollback: selected!.withRollback,
        });
        if (ending === "abort") {
          await expect(creating).rejects.toMatchObject({ code: "OPENCLAW_STATE_LEASE_ABORTED" });
        } else {
          await expect(creating).rejects.toThrow(/timed out.*openclaw worktrees gc/);
        }
      } finally {
        release.resolve();
        // The source holder shares cancellation for this fixture and must drain too.
        await Promise.allSettled([holder]);
      }
      expect(await service.listRegistryRecords()).toEqual([]);
      expect(await readPendingWorktrees(env)).toEqual([]);
      expect(await requireGit(repoRoot, ["branch", "--list", "openclaw/stopped-project"])).toBe("");
    },
  );

  it("publishes a reserved checkout while another creator holds allocation", async ({ signal }) => {
    config.worktreeMaxCount = 1;
    const held = holdMaterialization();
    const creating = service.create({ repoRoot, name: "publish-reserved", baseRef: "HEAD" });
    let releaseAllocation: (() => Promise<void>) | undefined;
    try {
      await withinTest(
        awaitGateBeforeSettlement(
          held.entered[0]!.promise,
          creating,
          "Checkout did not materialize",
        ),
        signal,
      );
      expect(await readPendingWorktrees(env)).toHaveLength(1);
      releaseAllocation = await holdLease(WORKTREE_CREATE_LEASE_SCOPE, "capacity");
      // An occupied allocation lane must not delay the count-neutral pending → live transaction.
      vi.spyOn(backoff, "sleepWithAbort").mockRejectedValue(
        new Error("Publication waited for the unrelated allocation holder"),
      );
      held.release.resolve();
      const created = await withinTest(creating, signal);
      expect(await readPendingWorktrees(env)).toEqual([]);
      expect(await service.listRegistryRecords()).toEqual([created]);
      expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
    } finally {
      held.release.resolve();
      await releaseAllocation?.();
      await Promise.allSettled([creating]);
    }
  });

  it("counts pending slots at admission and keeps them out of eviction", async ({ signal }) => {
    config.worktreeMaxCount = 1;
    const held = holdMaterialization();
    const creating = service.create({ repoRoot, name: "pending", baseRef: "HEAD" });
    const creates = [creating];
    const operations: Promise<unknown>[] = [creating];
    try {
      const checkoutPath = await withinTest(
        awaitGateBeforeSettlement(
          held.entered[0]!.promise,
          creating,
          "Checkout did not materialize",
        ),
        signal,
      );
      const pending = await readPendingWorktrees(env);
      expect(pending).toHaveLength(1);
      expect(pending[0]!.record.path).toBe(checkoutPath);
      const waiting = observePendingWait(pending[0]!.record.id);
      const overflow = service.create({ repoRoot, name: "overflow", baseRef: "HEAD" });
      creates.push(overflow);
      operations.push(overflow);
      await withinTest(
        awaitGateBeforeSettlement(
          waiting,
          overflow,
          "Cap contender did not wait for the pending slot",
        ),
        signal,
      );
      // A native clone may temporarily replace .git; pending custody still owns the whole path.
      const markerPath = path.join(checkoutPath, ".git");
      const marker = await fs.readFile(markerPath);
      await fs.unlink(markerPath);
      try {
        const collecting = service.gc();
        operations.push(collecting);
        const collection = await withinTest(collecting, signal);
        expect(collection.removed).toEqual([]);
        expect(collection.orphansDeleted).toBe(0);
        expect(collection.orphansRetired).toBe(0);
        expect((await fs.stat(checkoutPath)).isDirectory()).toBe(true);
      } finally {
        await fs.writeFile(markerPath, marker);
      }
      // Clone replacement can also leave no directory; GC must retain its fingerprint parent.
      const replacingPath = path.join(env.OPENCLAW_STATE_DIR!, "materializing-checkout");
      await fs.rename(checkoutPath, replacingPath);
      try {
        const collecting = service.gc();
        operations.push(collecting);
        const collection = await withinTest(collecting, signal);
        expect(collection.removed).toEqual([]);
        expect(collection.orphansDeleted).toBe(0);
        expect(collection.orphansRetired).toBe(0);
        expect((await fs.stat(path.dirname(checkoutPath))).isDirectory()).toBe(true);
      } finally {
        await fs.mkdir(path.dirname(checkoutPath), { recursive: true });
        await fs.rename(replacingPath, checkoutPath);
      }
      expect(await readPendingWorktrees(env)).toEqual(pending);
      expect(await requireGit(repoRoot, ["branch", "--list", "openclaw/overflow"])).toBe("");
    } finally {
      held.release.resolve();
      await Promise.allSettled(operations);
    }
    const [first, overflow] = await Promise.all(creates);
    const records = await service.listRegistryRecords();
    expect(records.filter(({ removedAt }) => removedAt === undefined).map(({ id }) => id)).toEqual([
      overflow!.id,
    ]);
    expect(records.filter(({ removedAt }) => removedAt !== undefined).map(({ id }) => id)).toEqual([
      first!.id,
    ]);
    expect(await readPendingWorktrees(env)).toEqual([]);
  });

  it.for(["name", "owner"] as const)(
    "deduplicates a pending %s before a second materialization",
    async (collision, { signal }) => {
      const held = holdMaterialization();
      const owner = { ownerKind: "session" as const, ownerId: "agent:main:first" };
      const creating = service.create({ repoRoot, name: "first", baseRef: "HEAD", ...owner });
      const operations: Promise<unknown>[] = [creating];
      const contender = {
        repoRoot,
        baseRef: "HEAD",
        name: collision === "name" ? "first" : "second",
        ownerKind: "session" as const,
        ownerId: collision === "name" ? "agent:main:second" : owner.ownerId,
      };
      try {
        await withinTest(
          awaitGateBeforeSettlement(
            held.entered[0]!.promise,
            creating,
            "Checkout did not materialize",
          ),
          signal,
        );
        const pending = await readPendingWorktrees(env);
        expect(pending).toHaveLength(1);
        const waiting =
          collision === "owner" ? observePendingWait(pending[0]!.record.id) : undefined;
        const duplicate = service.create(contender);
        operations.push(duplicate);
        if (waiting) {
          await withinTest(
            awaitGateBeforeSettlement(
              waiting,
              duplicate,
              "Owner contender did not wait for its pending checkout",
            ),
            signal,
          );
        } else {
          await expect(withinTest(duplicate, signal)).rejects.toThrow(/pending|already|in use/i);
        }
        expect(await readPendingWorktrees(env)).toEqual(pending);
      } finally {
        held.release.resolve();
        await Promise.allSettled(operations);
      }
      const first = await creating;
      if (collision === "owner") {
        expect(await operations[1]).toEqual(first);
        expect(await requireGit(repoRoot, ["branch", "--list", "openclaw/second"])).toBe("");
      }
      expect((await service.listRegistryRecords()).map(({ id }) => id)).toEqual([first.id]);
      expect(await readPendingWorktrees(env)).toEqual([]);
    },
  );

  it("lets a queued owner retry after the original creation rolls back", async ({ signal }) => {
    const entered = createDeferred();
    const release = createDeferred();
    const waiting = createDeferred();
    const retrySettled = createDeferred();
    const failure = new Error("synthetic first materialization failure");
    const execute = gitExec.executeGitCommand;
    let failMaterialization = true;
    vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
      if (failMaterialization && args[0] === "read-tree" && args.includes("-u")) {
        failMaterialization = false;
        entered.resolve();
        await release.promise;
        throw failure;
      }
      return await execute(cwd, args, options);
    });
    const acquire = stateLease.withOpenClawStateLeaseAsync;
    let firstMutation = true;
    let pendingId: string | undefined;
    vi.spyOn(stateLease, "withOpenClawStateLeaseAsync").mockImplementation(
      (options, context, run) => {
        const initial = options.scope === WORKTREE_MUTATION_LEASE_SCOPE && firstMutation;
        if (initial) {
          firstMutation = false;
        }
        if (options.scope === WORKTREE_MUTATION_LEASE_SCOPE && options.key === pendingId) {
          waiting.resolve();
        }
        const operation = acquire(options, context, run);
        // Let the queued owner enter after custody ends, before any outer rollback can repair it.
        return initial
          ? operation.catch(async (error: unknown) => {
              await retrySettled.promise;
              throw error;
            })
          : operation;
      },
    );
    const params = {
      repoRoot,
      name: "retry-owner",
      baseRef: "HEAD",
      ownerKind: "session" as const,
      ownerId: "agent:main:retry-owner",
    };
    const first = service.create(params);
    const operations: Promise<unknown>[] = [first];
    try {
      await withinTest(
        awaitGateBeforeSettlement(entered.promise, first, "First checkout did not materialize"),
        signal,
      );
      const pending = await readPendingWorktrees(env);
      expect(pending).toHaveLength(1);
      pendingId = pending[0]!.record.id;
      const retry = service.create(params);
      operations.push(retry);
      void retry.then(
        () => retrySettled.resolve(),
        () => retrySettled.resolve(),
      );
      await withinTest(
        awaitGateBeforeSettlement(
          waiting.promise,
          retry,
          "Retry did not wait for the pending checkout",
        ),
        signal,
      );
      release.resolve();
      await expect(withinTest(first, signal)).rejects.toThrow(failure.message);
      const created = await withinTest(retry, signal);
      expect(created.id).not.toBe(pendingId);
      expect(await readPendingWorktrees(env)).toEqual([]);
      expect((await service.listRegistryRecords()).map(({ id }) => id)).toEqual([created.id]);
      expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
    } finally {
      release.resolve();
      retrySettled.resolve();
      await Promise.allSettled(operations);
    }
  });

  it.for(["owner", "capacity"] as const)(
    "recovers a creator that dies while a %s contender waits for custody",
    async (contention, { signal }) => {
      config.worktreeMaxCount = 1;
      const entered = createDeferred();
      const release = createDeferred();
      const failure = new CommandProcessCleanupError();
      const execute = gitExec.executeGitCommand;
      let firstMaterialization = true;
      vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
        if (firstMaterialization && args[0] === "read-tree" && args.includes("-u")) {
          firstMaterialization = false;
          await fs.writeFile(path.join(cwd, "partial.txt"), "uncertain native output\n");
          entered.resolve();
          await release.promise;
          throw failure;
        }
        return await execute(cwd, args, options);
      });
      const owner = { ownerKind: "session" as const, ownerId: "agent:main:crashed" };
      const crashed = service.create({ repoRoot, name: "crashed", baseRef: "HEAD", ...owner });
      const operations: Promise<unknown>[] = [crashed];
      try {
        await withinTest(
          awaitGateBeforeSettlement(entered.promise, crashed, "Checkout did not materialize"),
          signal,
        );
        const [pending] = await readPendingWorktrees(env);
        expect(pending).toBeDefined();
        const record = pending!.record;
        const waiting = observePendingWait(record.id);
        const retry = service.create({
          repoRoot,
          suggestedName: "crashed",
          baseRef: "HEAD",
          ...owner,
          ownerId: contention === "owner" ? owner.ownerId : "agent:main:replacement",
        });
        operations.push(retry);
        await withinTest(
          awaitGateBeforeSettlement(waiting, retry, "Contender did not wait for checkout custody"),
          signal,
        );
        markPendingOwnerDead(record);
        release.resolve();
        await expect(withinTest(crashed, signal)).rejects.toThrow(failure.message);
        const replacement = await withinTest(retry, signal);
        expect(replacement.name).toMatch(/^crashed-[0-9a-f]{6}$/);
        expect(await fs.readFile(path.join(replacement.path, "README.md"), "utf8")).toBe("base\n");
        expect(await fs.readFile(path.join(record.path, "partial.txt"), "utf8")).toBe(
          "uncertain native output\n",
        );
        expect(await readPendingWorktrees(env)).toEqual([{ record, state: "recovering" }]);
        expect((await service.listRegistryRecords()).map(({ id }) => id)).toEqual([replacement.id]);
      } finally {
        release.resolve();
        await Promise.allSettled(operations);
      }
    },
  );

  it.each(["publication"] as const)(
    "rolls back the slot and registration after %s fails",
    async (stage) => {
      config.worktreeMaxCount = 1;
      const execute = gitExec.executeGitCommand;
      const failure = new Error(`synthetic ${stage} failure`);
      let failedPath: string | undefined;
      const injection =
        stage === "publication"
          ? vi
              .spyOn(registry, "insertRegistryWorktree")
              .mockImplementationOnce(async (_env, record) => {
                failedPath = record.path;
                throw failure;
              })
          : vi
              .spyOn(gitExec, "executeGitCommand")
              .mockImplementation(async (cwd, args, options) => {
                if (args[0] === "read-tree" && args.includes("-u")) {
                  failedPath = cwd;
                  throw failure;
                }
                return await execute(cwd, args, options);
              });
      await expect(service.create({ repoRoot, name: "retry", baseRef: "HEAD" })).rejects.toThrow(
        failure.message,
      );
      injection.mockRestore();
      expect(await readPendingWorktrees(env)).toEqual([]);
      expect(await service.listRegistryRecords()).toEqual([]);
      expect(failedPath).toBeDefined();
      await expect(fs.stat(failedPath!)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await requireGit(repoRoot, ["branch", "--list", "openclaw/retry"])).toBe("");
      const retry = await service.create({ repoRoot, name: "retry", baseRef: "HEAD" });
      expect(await fs.readFile(path.join(retry.path, "README.md"), "utf8")).toBe("base\n");
    },
  );

  it.each(["worker"] as const)(
    "reclaims a crashed owner's slot while retaining an uncertain %s checkout for recovery",
    async (kind) => {
      config.worktreeMaxCount = 1;
      const execute = gitExec.executeGitCommand;
      const failure =
        kind === "worker"
          ? new SqliteWorkerError("synthetic unknown materialization outcome", "outcome-unknown")
          : new CommandProcessCleanupError();
      const materialization = vi
        .spyOn(gitExec, "executeGitCommand")
        .mockImplementation(async (cwd, args, options) => {
          if (args[0] === "read-tree" && args.includes("-u")) {
            await fs.writeFile(path.join(cwd, "partial.txt"), "uncertain native output\n");
            throw failure;
          }
          return await execute(cwd, args, options);
        });
      await expect(service.create({ repoRoot, name: "crashed", baseRef: "HEAD" })).rejects.toThrow(
        failure.message,
      );
      materialization.mockRestore();
      const pending = await readPendingWorktrees(env);
      expect(pending).toHaveLength(1);
      const record = pending[0]!.record;
      expect(await fs.readFile(path.join(record.path, "partial.txt"), "utf8")).toBe(
        "uncertain native output\n",
      );
      markPendingOwnerDead(record);
      const recovered = await service.gc();
      expect(recovered).toMatchObject({
        removed: [],
        outcome: "partial",
        eligibleCount: 0,
        deferredCount: 0,
        failedCount: 1,
        orphansDeleted: 0,
        orphansRetired: 0,
        issues: [expect.objectContaining({ stage: "orphans", outcome: "failed", id: record.id })],
      });
      expect(recovered.retiredCheckoutPaths).toContain(record.path);
      expect(await readPendingWorktrees(env)).toEqual([
        expect.objectContaining({ record, state: "recovering" }),
      ]);
      expect(await fs.readFile(path.join(record.path, "partial.txt"), "utf8")).toBe(
        "uncertain native output\n",
      );
      const replacement = await service.create({ repoRoot, name: "replacement", baseRef: "HEAD" });
      expect(await fs.readFile(path.join(replacement.path, "README.md"), "utf8")).toBe("base\n");
      expect((await service.listRegistryRecords()).map(({ id }) => id)).toEqual([replacement.id]);
      expect(await fs.readFile(path.join(record.path, "partial.txt"), "utf8")).toBe(
        "uncertain native output\n",
      );
    },
  );
});
