import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { withWorktreeAllocationLease, withWorktreeMutationLease } from "./allocation.js";
import {
  readPendingWorktrees,
  readWorktreeSlotCount,
  recoverPendingWorktrees,
  releasePendingWorktree,
  reservePendingWorktree,
} from "./pending-slots.js";
import { readRegistryWorktrees } from "./registry-read.js";
import { insertRegistryWorktree } from "./registry.js";
import { makeWorktreeRecord } from "./service.test-support.js";
import type { ManagedWorktreeRecord } from "./types.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(closeStateDatabaseForTest);

it("retains pending custody on refused publication and publishes atomically in the worker", async () => {
  const root = dirs.make("worktree-pending-worker-");
  const env = { ...process.env, OPENCLAW_STATE_DIR: root };
  const record: ManagedWorktreeRecord = {
    id: "synthetic-pending",
    name: "pending",
    repoRoot: root,
    repoFingerprint: "0123456789abcdef",
    path: path.join(root, "pending"),
    branch: "worktree/pending",
    baseRef: "HEAD",
    ownerKind: "session",
    ownerId: "agent:main:pending",
    createdAt: 1,
    lastActiveAt: 1,
  };
  await withWorktreeAllocationLease({ env, id: record.id }, async (guard) => {
    const sql = observeMainThreadSql();
    try {
      await expect(reservePendingWorktree(env, record, {})).rejects.toThrow(
        "retained checkout lease",
      );
      await reservePendingWorktree(env, record, guard.workerAuthority);
      expect(await readWorktreeSlotCount(env)).toBe(1);
      await recoverPendingWorktrees(env, guard.workerAuthority);
      expect(await readRegistryWorktrees(env)).toEqual([]);
      expect(await readPendingWorktrees(env)).toEqual([{ record, state: "pending" }]);
      await expect(
        insertRegistryWorktree(
          env,
          { ...record, path: path.join(root, "changed") },
          {
            pendingId: record.id,
            workerAuthority: guard.workerAuthority,
          },
        ),
      ).rejects.toThrow("identity changed before publication");
      expect(await readPendingWorktrees(env)).toEqual([{ record, state: "pending" }]);
      expect(await readRegistryWorktrees(env)).toEqual([]);
      await expect(releasePendingWorktree(env, record.id, {})).rejects.toThrow(
        "retained checkout lease",
      );
      sql.expectIdle();
    } finally {
      sql.restore();
    }
  });
  await withWorktreeMutationLease({ env, id: record.id }, async (guard) => {
    await expect(reservePendingWorktree(env, record, guard.workerAuthority)).rejects.toThrow(
      "allocation lease",
    );
    await insertRegistryWorktree(env, record, {
      pendingId: record.id,
      workerAuthority: guard.workerAuthority,
    });
  });
  expect(await readPendingWorktrees(env)).toEqual([]);
  expect(await readWorktreeSlotCount(env)).toBe(1);
  expect(await readRegistryWorktrees(env)).toEqual([record]);
});

it("keeps live identity checks exact while reserving and counting worktrees", async () => {
  const root = dirs.make("worktree-live-identity-");
  const env = { ...process.env, OPENCLAW_STATE_DIR: root };
  const live = makeWorktreeRecord(root, "live", {
    name: "saved",
    path: path.join(root, "other") + "\\saved",
    ownerId: "agent:main:live",
  });
  const next = makeWorktreeRecord(root, "next", {
    path: path.join(root, "next"),
    ownerId: "agent:main:next",
  });
  await insertRegistryWorktree(env, live);
  const candidates = (patch: Partial<ManagedWorktreeRecord>) =>
    readRegistryWorktrees(env, {
      liveOnly: true,
      reservationCandidatesFor: { ...next, ...patch },
    });
  expect(await candidates({})).toEqual([]);
  expect(await candidates({ name: live.name })).toEqual([live]);
  expect(await candidates({ ownerId: live.ownerId })).toEqual([live]);
  await withWorktreeAllocationLease({ env, id: live.id }, async ({ workerAuthority }) => {
    await expect(
      reservePendingWorktree(env, { ...next, id: live.id }, workerAuthority),
    ).rejects.toThrow("live or pending checkout");
  });
  await withWorktreeAllocationLease({ env, id: next.id }, async ({ workerAuthority }) => {
    const reserve = (patch: Partial<ManagedWorktreeRecord>) =>
      reservePendingWorktree(env, { ...next, ...patch }, workerAuthority);
    for (const conflict of [
      { ownerId: live.ownerId },
      { path: live.path, repoFingerprint: "fedcba9876543210" },
      { name: live.name, path: path.join(root, "saved") },
    ]) {
      await expect(reserve(conflict)).rejects.toThrow("live or pending checkout");
    }
    expect(await readWorktreeSlotCount(env)).toBe(1);
    await reserve({
      name: live.name,
      path: path.join(root, "saved"),
      repoFingerprint: "fedcba9876543210",
    });
    await releasePendingWorktree(env, next.id, workerAuthority);
    await reserve({ name: "aved", path: path.join(root, "aved") });
    expect(await readWorktreeSlotCount(env)).toBe(2);
    await releasePendingWorktree(env, next.id, workerAuthority, true);
    expect(await readWorktreeSlotCount(env)).toBe(1);
    expect(await readPendingWorktrees(env)).toMatchObject([{ state: "recovering" }]);
  });
});

it("allows restoring a removed checkout with a currently active owner", async () => {
  const root = dirs.make("worktree-restore-identity-");
  const env = { ...process.env, OPENCLAW_STATE_DIR: root };
  const restored = makeWorktreeRecord(root, "restoring", {
    path: path.join(root, "restoring"),
    ownerId: "agent:main:restore",
  });
  await insertRegistryWorktree(env, { ...restored, removedAt: 2 });
  await insertRegistryWorktree(
    env,
    makeWorktreeRecord(root, "active", {
      path: path.join(root, "active"),
      ownerId: restored.ownerId,
    }),
  );
  await withWorktreeAllocationLease({ env, id: restored.id }, async ({ workerAuthority }) => {
    await reservePendingWorktree(env, restored, workerAuthority);
    expect(await readWorktreeSlotCount(env)).toBe(2);
    await releasePendingWorktree(env, restored.id, workerAuthority);
  });
});
