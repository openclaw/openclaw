import { beforeEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { runGitWorkerOperation } from "../../infra/git-worker.js";
import { createWorktreeCapacityOwner } from "./capacity-owner.js";
import { evictManagedWorktree } from "./eviction.js";
import { WorktreeGcProgress } from "./gc-progress.js";
import type { GitWorktreeOperation, WorktreeEvictionReason } from "./git-worktree-operations.js";
import type { PendingWorktreeSlot } from "./pending-slots.worker.js";
import { WorktreePendingMergeError } from "./removal-errors.js";
import { worktreeRunLeaseScope } from "./run-lease-owner.js";
import { makeWorktreeRecord } from "./service.test-support.js";
import { useWorktreeStateRoots } from "./state-fixture.test-support.js";
import type { ManagedWorktreeRecord } from "./types.js";

const inventory = vi.hoisted(() => ({
  records: new Array<ManagedWorktreeRecord>(),
  live: new Set<string>(),
  reasons: new Map<string, WorktreeEvictionReason>(),
  failures: new Set<string>(),
  evictions: new Array<string>(),
  pendingCount: 0,
  pending: new Array<PendingWorktreeSlot>(),
  beforeScan: undefined as (() => Promise<void>) | undefined,
  beforeEvict: undefined as ((id: string) => Promise<void>) | undefined,
  unreadable: false,
}));
vi.mock("./registry-read.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./registry-read.js")>()),
  readRegistryWorktrees: async () => inventory.records,
  readLiveRegistryWorktreeIds: async () => inventory.records.map((item) => item.id),
  readLiveWorktreeRunLeaseScopes: async () => [...inventory.live].map(worktreeRunLeaseScope),
  readWorktreeCleanupState: async () => ({
    records: inventory.records,
    leases: {
      liveScopes: [...inventory.live].map(worktreeRunLeaseScope),
      staleScopes: [],
    },
  }),
}));
vi.mock("./pending-slots.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pending-slots.js")>()),
  readWorktreeSlotCount: async () => inventory.records.length + inventory.pendingCount,
  readPendingWorktrees: async () => inventory.pending,
}));
vi.mock("../../infra/git-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/git-worker.js")>()),
  runGitWorkerOperation: vi.fn(async (operation: GitWorktreeOperation) => {
    if (operation.type === "worktree.eviction-repositories") {
      await inventory.beforeScan?.();
      return operation.input.repoRoots.map((repoRoot) => ({
        repoRoot,
        commonDir: inventory.unreadable ? undefined : "/source/.git",
        heads: {},
      }));
    }
    if (operation.type === "worktree.eviction-classify") {
      return operation.input.records.map(({ id }) => ({
        id,
        reason: inventory.reasons.get(id) ?? "idle-age",
      }));
    }
    throw new Error(`Unexpected Git operation: ${operation.type}`);
  }),
}));
vi.mock("../../gateway/worktree-merged-heads.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/worktree-merged-heads.js")>()),
  readKnownWorktreeMergedHeads: async () => [],
}));
vi.mock("./eviction.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./eviction.js")>()),
  evictManagedWorktree: async ({
    record: victim,
    reason,
  }: Parameters<typeof evictManagedWorktree>[0]) => {
    await inventory.beforeEvict?.(victim.id);
    inventory.evictions.push(`${victim.id}:${reason}`);
    if (inventory.failures.has(victim.id)) {
      throw new Error("synthetic removal failure");
    }
    inventory.records = inventory.records.filter((entry) => entry.id !== victim.id);
    return reason;
  },
}));

const tempDirs = useWorktreeStateRoots();
let env: NodeJS.ProcessEnv;

const record = (id: string, lastActiveAt: number) =>
  makeWorktreeRecord("/source", id, {
    path: `/worktrees/${id}`,
    ownerId: `owner-${id}`,
    lastActiveAt,
  });

beforeEach(() => {
  const root = tempDirs.make("openclaw-worktree-capacity-");
  env = { ...process.env, OPENCLAW_STATE_DIR: root };
  inventory.records = [];
  inventory.live.clear();
  inventory.reasons.clear();
  inventory.failures.clear();
  inventory.evictions = [];
  inventory.pendingCount = 0;
  inventory.pending = [];
  inventory.beforeScan = undefined;
  inventory.beforeEvict = undefined;
  inventory.unreadable = false;
  vi.clearAllMocks();
});

const owner = (maxCount: number, environment = env) =>
  createWorktreeCapacityOwner({
    env: environment,
    getConfig: () => ({ worktreeMaxCount: maxCount }),
  });

async function cleanup(maxCount: number, progress = new WorktreeGcProgress()) {
  await owner(maxCount).cleanup({
    records: inventory.records,
    hasLiveLease: (id) => inventory.live.has(id),
    progress,
    guard: {},
    checkpoint: async () => {},
  });
  return progress.result;
}

it("evicts merged, cumulative squash, then oldest protected manual work, retaining live owners", async () => {
  inventory.records = [
    record("live", 0),
    { ...record("dirty-manual", 1), ownerKind: "manual", gcProtection: "nested repository" },
    record("squashed", 2),
    record("merged", 3),
  ];
  inventory.live.add("live");
  inventory.reasons.set("squashed", "squashed");
  inventory.reasons.set("merged", "merged");
  expect(await cleanup(0)).toMatchObject({
    removed: ["merged", "squashed", "dirty-manual"],
    limitsSatisfied: false,
    protectionReasons: { "live-refused": 1 },
  });
  const capacity = owner(1);
  await expect(capacity.withAllocation({ env }, capacity.admit)).rejects.toMatchObject({
    reason: "capacity-active-runs",
    message: expect.stringMatching(/cap 1.*owner-live.*Wait for active runs to finish/),
  });
});

it("keeps a pending reservation distinct from a capacity cleanup refusal", async () => {
  const pending = record("pending", 0);
  inventory.pendingCount = 1;
  inventory.pending = [{ record: pending, state: "pending" }];
  const capacity = owner(1);
  await expect(capacity.withAllocation({ env }, capacity.admit)).rejects.toMatchObject({
    worktreeId: pending.id,
    capacityLimit: expect.any(Function),
  });
  expect(inventory.evictions).toEqual([]);
});

it("does no Git classification below the cap and stops after freeing the requested slot", async () => {
  inventory.records = [record("old", 1), record("new", 2)];
  const progress = new WorktreeGcProgress();
  await cleanup(2, progress);
  expect(runGitWorkerOperation).not.toHaveBeenCalled();
  expect(inventory.evictions).toEqual([]);
  expect((await cleanup(1, progress)).removed).toEqual(["old"]);
  expect(inventory.records.map((item) => item.id)).toEqual(["new"]);
  expect(progress.result.limitsSatisfied).toBe(true);
});

it("protects a pending merge and frees the next available slot", async () => {
  inventory.records = [record("merging", 0), record("idle", 1)];
  inventory.beforeEvict = async (id) => {
    if (id === "merging") {
      throw new WorktreePendingMergeError("Workspace integration is pending");
    }
  };
  expect(await cleanup(1)).toMatchObject({
    removed: ["idle"],
    failedCount: 0,
    protectedCount: 1,
    protectionReasons: { "pending-merge": 1 },
    limitsSatisfied: true,
  });
  expect(inventory.records.map((item) => item.id)).toEqual(["merging"]);
});

it("does not repeat a failed victim while draining later allocation batches", async () => {
  const victims = Array.from({ length: 9 }, (_, index) => `victim-${index}`);
  inventory.records = [record("blocked", 0), ...victims.map((id, index) => record(id, index + 1))];
  inventory.failures.add("blocked");
  const result = await cleanup(0);
  expect(inventory.evictions).toEqual(["blocked", ...victims].map((id) => `${id}:idle-age`));
  expect(result).toMatchObject({
    removed: victims,
    failedCount: 1,
    limitsSatisfied: false,
    issues: [
      {
        id: "blocked",
        stage: "limits",
        outcome: "failed",
        reason: expect.stringContaining("synthetic removal failure"),
      },
    ],
  });
});

it("keeps unreadable idle repositories eligible instead of inventing mutual dependencies", async () => {
  inventory.records = [record("unreadable-first", 1), record("unreadable-second", 2)];
  inventory.unreadable = true;
  expect(await cleanup(0)).toMatchObject({
    removed: ["unreadable-first", "unreadable-second"],
    limitsSatisfied: true,
  });
});

it("admits the first waiter before the next purge and shares the scan across independent callers", async ({
  signal,
}) => {
  inventory.records = [
    record("left-source", 0),
    record("right-source", 1),
    record("first-idle", 2),
    record("second-idle", 3),
    record("extra-idle", 4),
  ];
  inventory.pendingCount = 1;
  inventory.live.add("left-source");
  inventory.live.add("right-source");
  const scanned = createDeferred();
  const release = createDeferred();
  inventory.beforeScan = async () => {
    scanned.resolve();
    await release.promise;
  };
  const secondEviction = createDeferred();
  const releaseSecond = createDeferred();
  inventory.beforeEvict = async (id) => {
    if (id === "second-idle") {
      secondEviction.resolve();
      await releaseSecond.promise;
    }
  };
  const cancel = new AbortController();
  const jobs: Promise<void>[] = [];
  const allocate = (name: string, requestSignal = signal) => {
    const environment = { ...env };
    const capacity = owner(6, environment);
    const contended = createDeferred();
    let refused = false;
    jobs.push(
      capacity.withAllocation(
        {
          env: environment,
          signal: requestSignal,
          commitGuard: () => {
            if (refused) {
              contended.resolve();
            }
          },
        },
        async (guard) => {
          try {
            await capacity.admit(guard);
          } catch (error) {
            refused = true;
            throw error;
          }
          inventory.records.push(record(name, 5));
        },
      ),
    );
    return contended.promise;
  };
  try {
    void allocate("left");
    await withinTest(scanned.promise, signal);
    await withinTest(allocate("right"), signal);
    await withinTest(allocate("canceled", AbortSignal.any([signal, cancel.signal])), signal);
    const failure = expect(jobs[2]).rejects.toThrow("request canceled");
    cancel.abort(new Error("request canceled"));
    await withinTest(failure, signal);
    expect(inventory.evictions).toEqual([]);
    release.resolve();
    await withinTest(secondEviction.promise, signal);
    expect(inventory.records.filter((r) => r.id === "left" || r.id === "right")).toHaveLength(1);
    expect(inventory.evictions).toEqual(["first-idle:idle-age"]);
    releaseSecond.resolve();
    await withinTest(Promise.all(jobs.slice(0, 2)), signal);
  } finally {
    release.resolve();
    releaseSecond.resolve();
    await Promise.allSettled(jobs);
  }
  expect(inventory.evictions).toEqual(["first-idle:idle-age", "second-idle:idle-age"]);
  expect(inventory.records.map(({ id }) => id).toSorted()).toEqual([
    "extra-idle",
    "left",
    "left-source",
    "right",
    "right-source",
  ]);
  expect(runGitWorkerOperation).toHaveBeenCalledExactlyOnceWith(
    {
      type: "worktree.eviction-repositories",
      input: { repoRoots: ["/source"], includeHeads: false },
    },
    expect.anything(),
  );
});

it("ranks only at high-water and preserves partial progress when leases block the low-water target", async () => {
  const records = Array.from({ length: 32 }, (_, i) => record("checkout-" + i, i));
  const protectedIds = records.slice(15).map(({ id }) => id);
  inventory.records = records.slice(0, -1);
  inventory.live = new Set(protectedIds);
  expect(await cleanup(32)).toMatchObject({ removed: [], limitsSatisfied: true });
  expect(runGitWorkerOperation).not.toHaveBeenCalled();

  inventory.records = records;
  const result = await cleanup(32);
  expect(result).toMatchObject({
    removed: Array.from({ length: 15 }, (_, i) => "checkout-" + i),
    limitsSatisfied: true,
    protectionReasons: { "live-refused": 17 },
  });
  expect(inventory.records.map(({ id }) => id)).toEqual(protectedIds);
});
