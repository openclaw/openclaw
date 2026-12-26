import fs from "node:fs/promises";
import path from "node:path";
import { Value } from "typebox/value";
import { afterEach, expect, it, vi } from "vitest";
import { WorktreesGcResultSchema } from "../../../packages/gateway-protocol/src/schema/worktrees.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { WorktreeGcProgress } from "../../agents/worktrees/gc-progress.js";
import { initializeGitFixture } from "../../agents/worktrees/git-fixture.test-support.js";
import * as registryRead from "../../agents/worktrees/registry-read.js";
import { WorktreePendingMergeError } from "../../agents/worktrees/removal-errors.js";
import { managedWorktrees, WorktreeSnapshotError } from "../../agents/worktrees/service.js";
import type {
  ManagedWorktreeGcResult,
  ManagedWorktreeRecord,
} from "../../agents/worktrees/types.js";
import * as gitReads from "../../infra/git-read-cache.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import { registerProjectRegistry, removeProjectRegistry } from "../../projects/project-registry.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../../state/openclaw-state-db.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../../test-utils/gateway-scheduler-clock.js";
import { startWorktreeMaintenance } from "../worktree-maintenance.js";
import * as localStateOwner from "./local-state-owner.js";
import { worktreesHandlers } from "./worktrees.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(async () => {
  vi.restoreAllMocks();
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
});

const record: ManagedWorktreeRecord = {
  id: "worktree-id",
  name: "task-one",
  repoFingerprint: "0123456789abcdef",
  repoRoot: "/repo",
  path: "/state/worktrees/0123456789abcdef/task-one",
  branch: "openclaw/task-one",
  baseRef: "HEAD",
  ownerKind: "manual",
  createdAt: 1,
  lastActiveAt: 2,
};

const emptyConfigContext = { getRuntimeConfig: () => ({}) };
const admin = { client: { connect: { scopes: ["operator.admin"] } }, context: emptyConfigContext };
const writer = { client: { connect: { scopes: ["operator.write"] } }, context: emptyConfigContext };
function requests(defaults: Record<string, unknown> = {}) {
  return async (method: string, params = {}, extras = defaults, respond = vi.fn()) => {
    await worktreesHandlers[`worktrees.${method}`]?.({ params, respond, ...extras } as never);
    return respond.mock.calls[0];
  };
}
async function expectResult(request: ReturnType<ReturnType<typeof requests>>, expected: unknown) {
  const response = await request;
  expect(response).toEqual([true, expected, undefined]);
  return response?.[1];
}
function expectForbidden(response: Awaited<ReturnType<ReturnType<typeof requests>>>) {
  const scope = "operator.admin";
  expect(response?.[0]).toBe(false);
  expect(response?.[2]).toMatchObject({
    code: "FORBIDDEN",
    message: `missing scope: ${scope}`,
    details: { code: "MISSING_SCOPE", missingScope: scope, requiredScopes: [scope] },
  });
}

it("routes checkout operations through the managed worktree service", async () => {
  const deferred: ManagedWorktreeRecord = {
    ...record,
    gcProtection: "branch-moved",
    gcRetry: { stage: "snapshot", elapsedMs: 120_000, attempts: 1, retryAt: 7_200_000 },
  };
  const removed = { removed: true, snapshotRef: "refs/snapshot" };
  const restored = { ...record, snapshotRef: removed.snapshotRef };
  vi.spyOn(managedWorktrees, "list").mockResolvedValue([deferred]);
  const create = vi.spyOn(managedWorktrees, "create").mockResolvedValue(deferred);
  const remove = vi.spyOn(managedWorktrees, "remove").mockResolvedValue(removed);
  vi.spyOn(managedWorktrees, "restore").mockResolvedValue({ ...deferred, ...restored });
  const invoke = requests();
  const createParams = { repoRoot: "/repo", name: "task-one", baseRef: "main" };

  await expectResult(invoke("list"), { worktrees: [record] });
  await expectResult(invoke("list", {}, admin), {
    worktrees: [{ ...record, gcProtection: "branch-moved" }],
  });
  await expectResult(invoke("create", createParams, admin), record);
  await expectResult(invoke("remove", { id: record.id, force: true }), removed);
  await expectResult(invoke("restore", { id: record.id }), restored);
  // mock-isolation: Response projection consumes an already accepted local owner.
  using ownerGuard = vi.spyOn(localStateOwner, "captureLocalStateMutationGuard");
  ownerGuard.mockReturnValue(() => {});
  for (const [method, params] of [
    ["create", { repoRoot: "/repo" }],
    ["restore", { id: record.id }],
  ] as const) {
    await expectResult(invoke(method, { ...params, expectedOwnerId: "gateway-owner" }, admin), {
      ...(method === "restore" ? restored : record),
      gcProtection: "branch-moved",
    });
  }
  expect(create).toHaveBeenCalledWith({
    ...createParams,
    ownerKind: "manual",
    runSetupScript: true,
  });
  expect(remove).toHaveBeenCalledWith({
    id: record.id,
    reason: "manual-delete",
    allowSnapshotLoss: true,
    retryPreserved: undefined,
    onRemovalRecorded: expect.any(Function),
  });
  const preserved = {
    state: "preserved",
    reason: "nested-repository",
    attempts: 1,
    nextAttemptAt: null,
  };
  remove.mockResolvedValue({ removed: false, preserved });
  await expectResult(invoke("remove", { id: record.id }), { removed: false, preserved });
  await expectResult(invoke("remove", { id: record.id, retryPreserved: true }), {
    removed: false,
    preserved,
  });
  expect(remove).toHaveBeenLastCalledWith(expect.objectContaining({ retryPreserved: true }));
});

it("reports a recorded removal only to its current owner and preserves uncertainty", async () => {
  const checkOwner = vi.fn<() => void>();
  vi.spyOn(localStateOwner, "captureLocalStateMutationGuard").mockReturnValue(checkOwner);
  const uncertain = new SqliteWorkerError("settlement outcome unknown", "outcome-unknown");
  vi.spyOn(managedWorktrees, "remove")
    .mockRejectedValueOnce(uncertain)
    .mockImplementation(async ({ onRemovalRecorded }) => {
      onRemovalRecorded?.();
      throw uncertain;
    });
  vi.spyOn(managedWorktrees, "removeIfLossless").mockImplementation(async (_id, guard) => {
    guard?.onRemovalRecorded?.();
    return true;
  });
  const list = vi.spyOn(managedWorktrees, "listRegistryRecords");
  const read = vi
    .spyOn(registryRead, "readRegistryWorktree")
    .mockRejectedValue(new Error("status read failed"));
  const invoke = requests(admin);
  const failure = async (ifLossless = false) => {
    const reply = await invoke("remove", { id: record.id, expectedOwnerId: "owner", ifLossless });
    expect(reply).toMatchObject([false, undefined, { code: "UNAVAILABLE", retryable: false }]);
    return reply?.[2]?.message;
  };

  expect(await failure()).toBe(String(uncertain));
  expect(await failure()).toBe(
    `Worktree removal was recorded. Finalization reported an error. ${String(uncertain)}\nIf you need recovery, check the worktree list on this Gateway for a retained snapshot.`,
  );
  expect(await failure(true)).toBe(
    "Worktree removal was recorded. Cleanup status could not be read. Error: status read failed\nIf you need recovery, check the worktree list on this Gateway for a retained snapshot.",
  );
  expect(read).toHaveBeenCalledExactlyOnceWith(expect.anything(), record.id);
  expect(list).not.toHaveBeenCalled();

  checkOwner.mockImplementation(() => {
    throw new Error("owner changed");
  });
  expect(await failure()).toBe("Error: owner changed");
  expect(await failure(true)).toBe("Error: owner changed");
});

it("lists branches for admin clients and configured workspaces only", async () => {
  const branches = vi.spyOn(gitReads, "runGitReadOperation").mockResolvedValue({ branches: [] });
  const invoke = requests(admin);

  for (const includeRepositoryStatus of [false, true]) {
    const options = includeRepositoryStatus ? { includeRepositoryStatus: true } : {};
    const response = await invoke("branches", { repoRoot: "/anywhere", ...options });
    expect(response).toEqual([true, { branches: [] }, undefined]);
    expect(branches).toHaveBeenCalledWith(
      {
        type: "repository.branches",
        input: { repoRoot: "/anywhere", includeRepositoryStatus: options.includeRepositoryStatus },
      },
      expect.objectContaining({ snapshot: true }),
    );
  }

  const denied = await invoke("branches", { repoRoot: "/anywhere" }, writer);
  expectForbidden(denied);
});

it("authorizes registered project aliases but not outside paths", async () => {
  const root = tempDirs.make("openclaw-branches-project-");
  const repoRoot = await fs.realpath(
    await initializeGitFixture(root, "registered", "README.md", "registered\n"),
  );
  const alias = path.join(root, "registered-link");
  const outside = path.join(root, "outside");
  await fs.symlink(repoRoot, alias, "dir");
  await fs.mkdir(outside);
  const project = await registerProjectRegistry({ path: repoRoot, name: "Registered" });
  const create = vi.spyOn(managedWorktrees, "create").mockResolvedValue(record);
  const branches = vi.spyOn(gitReads, "runGitReadOperation").mockResolvedValue({ branches: [] });
  const invoke = requests(writer);
  try {
    const allowed = await invoke("branches", { repoRoot: alias });
    expect(allowed).toEqual([true, { branches: [] }, undefined]);
    expect(branches).toHaveBeenCalledWith(
      { type: "repository.branches", input: { repoRoot, includeRepositoryStatus: undefined } },
      expect.objectContaining({ snapshot: true }),
    );

    const created = await invoke("create", {
      repoRoot: alias,
      name: "registered-task",
    });
    expect(created?.[0]).toBe(true);
    expect(create).toHaveBeenCalledWith({
      repoRoot,
      name: "registered-task",
      baseRef: undefined,
      ownerKind: "manual",
      runSetupScript: false,
    });

    expectForbidden(await invoke("branches", { repoRoot: outside }));
  } finally {
    await removeProjectRegistry(project);
  }
});

it("returns queued, running and completed GC receipts", async () => {
  const clock = createGatewaySchedulerClock();
  const scheduler = createTestGatewayScheduler(clock.clock);
  const sweep = createDeferred<ManagedWorktreeGcResult>();
  const runGc = vi.spyOn(managedWorktrees, "gc").mockReturnValue(sweep.promise);
  const config = {};
  const context = { getRuntimeConfig: () => config };
  const maintenance = startWorktreeMaintenance({
    scheduler,
    getRuntimeConfig: context.getRuntimeConfig,
    onComplete: vi.fn(),
    onError: vi.fn(),
  });
  const invoke = requests({ context });
  let running: Promise<void> | void = undefined;
  const result: ManagedWorktreeGcResult = {
    ...new WorktreeGcProgress().result,
    removed: ["removed"],
    outcome: "partial",
    limitsSatisfied: false,
    issueCount: 1,
    eligibleCount: 2,
    failedCount: 1,
    issues: [{ id: "retained", stage: "idle", outcome: "failed", reason: "offline" }],
  };
  try {
    const receipt = await expectResult(invoke("gc"), expect.objectContaining({ state: "queued" }));
    expect(runGc).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({
      state: "queued",
      jobId: expect.any(String),
      eligibleCount: 0,
      deferredCount: 0,
      failedCount: 0,
    });
    expect(Value.Check(WorktreesGcResultSchema, receipt)).toBe(true);
    expect(await invoke("gc", { retryDeferred: true })).toEqual([
      false,
      undefined,
      expect.objectContaining({
        code: "UNAVAILABLE",
        message: expect.stringContaining(receipt.jobId),
        details: { mutationAccepted: false },
      }),
    ]);

    running = clock.advanceBy(0);
    const pending = await invoke("gc", { jobId: receipt.jobId });
    expect(pending?.[1]).toMatchObject({ jobId: receipt.jobId, state: "running" });
    sweep.resolve(result);
    await running;
    const completed = await expectResult(
      invoke("gc", { jobId: receipt.jobId }),
      expect.objectContaining({ ...result, jobId: receipt.jobId, state: "completed" }),
    );
    expect(Value.Check(WorktreesGcResultSchema, completed)).toBe(true);
  } finally {
    sweep.resolve(result);
    await running;
    await maintenance.stop();
    await scheduler.stop();
    runGc.mockRestore();
  }
});

it("maps snapshot failures onto a structured removed=false result", async () => {
  vi.spyOn(managedWorktrees, "remove").mockRejectedValue(
    new WorktreeSnapshotError("nested gitlink"),
  );
  const invoke = requests();
  await expectResult(invoke("remove", { id: record.id }), {
    removed: false,
    snapshotError: "nested gitlink",
  });
});

it("refuses removal of a pending integration without admitting a mutation", async () => {
  const pending = new WorktreePendingMergeError("Workspace integration is pending");
  vi.spyOn(managedWorktrees, "remove").mockRejectedValue(pending);
  const response = await requests()("remove", { id: record.id });

  expect(response?.[0]).toBe(false);
  expect(response?.[2]).toMatchObject({
    code: "UNAVAILABLE",
    message: String(pending),
    retryable: false,
    details: { code: "WORKSPACE_INTEGRATION_PENDING", mutationAccepted: false },
  });
});

it("returns only this call's reason for a kept lossless removal", async () => {
  const kept = { outcome: "retained-busy" as const, at: 5 };
  const reason = "Workspace integration is pending";
  vi.spyOn(managedWorktrees, "removeIfLossless").mockImplementation(async (_id, guard) => {
    guard?.onCleanup?.({ ...kept, reason });
    return false;
  });
  const stored = vi.spyOn(registryRead, "readRegistryWorktree");
  const invoke = requests();

  stored.mockResolvedValueOnce({ ...record, runEndCleanup: kept });
  await expectResult(invoke("remove", { id: record.id, ifLossless: true }), {
    removed: false,
    cleanup: { ...kept, reason },
  });
  // A different stored receipt is not this call's, so it keeps its own fields.
  stored.mockResolvedValueOnce({ ...record, runEndCleanup: { ...kept, at: 4 } });
  await expectResult(invoke("remove", { id: record.id, ifLossless: true }), {
    removed: false,
    cleanup: { ...kept, at: 4 },
  });
});

it.each([
  ["create", { repoRoot: "" }],
  ["remove", { id: record.id, force: true, ifLossless: true }],
  [
    "remove",
    { id: record.id, ownerCleanup: { terminalBefore: 1 } },
    "ownerCleanup requires ifLossless: true",
  ],
  [
    "remove",
    { id: record.id, ifLossless: true, ownerCleanup: { terminalBefore: Date.now() } },
    "ownerCleanup.terminalBefore must be at least 24 hours in the past",
  ],
  ["remove", { id: record.id, ifLossless: true, ownerCleanup: { terminalBefore: -1 } }],
  [
    "remove",
    { id: record.id, ifLossless: true, ownerCleanup: { terminalBefore: 1 }, retryPreserved: true },
  ],
])(
  "refuses invalid %s parameters before admitting a mutation",
  async (method, params, message?: string) => {
    const response = await requests()(method, params);

    expect(response?.[0]).toBe(false);
    expect(response?.[2]).toMatchObject({
      code: "INVALID_REQUEST",
      details: { mutationAccepted: false },
      ...(message ? { message } : {}),
    });
  },
);

it(
  "fences recovery relocation through real paired requester and workspace authority",
  { timeout: 90_000 },
  async ({ signal }) => {
    const { proveWorkspaceRecoveryAuthority } =
      await import("./worktrees-recovery.test-support.js");
    await proveWorkspaceRecoveryAuthority(signal);
  },
);

it("requires an explicit state owner and administrator for file recovery", async () => {
  const invoke = requests();
  const params = {
    sessionKey: "agent:main:dashboard:recovery",
    path: "artifacts/archive.tgz",
    recoveryId: "4efcb376-a2d2-482e-98fe-9f5a79bbf466",
  };
  const missingOwner = await invoke("recoverFile", params, admin);
  expect(missingOwner?.[0]).toBe(false);
  expect(missingOwner?.[2]).toMatchObject({ code: "INVALID_REQUEST" });
  expectForbidden(await invoke("recoverFile", { ...params, expectedOwnerId: "owner" }, writer));
});
