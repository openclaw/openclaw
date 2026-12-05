import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as worktreeGit from "../../agents/worktrees/git.js";
import { insertRegistryWorktreeInDatabase } from "../../agents/worktrees/registry-run-end.worker.js";
import { getRegistryWorktree } from "../../agents/worktrees/registry.test-support.js";
import { admitWorktreeRunLeaseInDatabase } from "../../agents/worktrees/run-lease-store.kernel.js";
import { managedWorktrees, ManagedWorktreeService } from "../../agents/worktrees/service.js";
import {
  git,
  initializeManagedWorktreeTestRepository,
  makeWorktreeRecord,
} from "../../agents/worktrees/service.test-support.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  closeOpenClawStateDatabaseForTest,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import { worktreesHandlers } from "./worktrees.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => {
  vi.restoreAllMocks();
  closeOpenClawStateDatabaseForTest();
  clearRuntimeConfigSnapshot();
});

it("checks the target Git lock without resolving paths for 800 unrelated run leases", async () => {
  setRuntimeConfigSnapshot({});
  const root = await fs.realpath(tempDirs.make("openclaw-worktrees-gateway-lock-scale-"));
  const repoRoot = await initializeManagedWorktreeTestRepository(root);
  const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
  const service = new ManagedWorktreeService({ env });
  vi.spyOn(managedWorktrees, "remove").mockImplementation(service.remove.bind(service));
  const target = await service.create({ repoRoot, name: "target", ownerKind: "manual" });
  await git(repoRoot, "worktree", "lock", "--reason", "operator custody", target.path);
  const registrations = await worktreeGit.listGitWorktrees(repoRoot);
  const peers = Array.from({ length: 800 }, (_, index) =>
    makeWorktreeRecord(repoRoot, `peer-${index}`, {
      path: path.join(root, "peers", `peer-${index}`),
    }),
  );
  runOpenClawStateWriteTransaction(
    ({ db }) => {
      for (const record of peers) {
        insertRegistryWorktreeInDatabase(db, { record });
        admitWorktreeRunLeaseInDatabase(db, {
          worktreeId: record.id,
          token: record.id,
          pid: process.pid,
          startTime: null,
          now: 1,
        });
      }
    },
    { env },
  );
  // Fix Git listing order so the target is last on every filesystem.
  vi.spyOn(worktreeGit, "listGitWorktrees").mockResolvedValue([
    ...peers.map((peer) => ({ path: peer.path, lockedReason: `openclaw pid=${process.pid}` })),
    ...registrations,
  ]);
  const candidates = new Set([target.path, ...peers.map((peer) => peer.path)]);
  const resolve = path.resolve;
  let resolutions = 0;
  vi.spyOn(path, "resolve").mockImplementation((...segments) => {
    if (segments.length === 1 && candidates.has(segments[0]!)) {
      resolutions++;
    }
    return resolve(...segments);
  });

  const reply = await call("worktrees.remove", { id: target.id });
  expect(reply).toMatchObject([
    false,
    undefined,
    { message: expect.stringContaining("worktree has a foreign lock: operator custody") },
  ]);
  expect(reply?.[2]?.message).not.toContain("Worktree removal was recorded.");
  expect(resolutions).toBeLessThanOrEqual(10);
  expect(getRegistryWorktree(env, target.id)?.removedAt).toBeUndefined();
  await expect(fs.stat(target.path)).resolves.toBeDefined();
});

async function call(method: keyof typeof worktreesHandlers, params: Record<string, unknown>) {
  const respond = vi.fn();
  await worktreesHandlers[method]?.({ params, respond } as never);
  return respond.mock.calls[0];
}

it("reports a recorded removal when the branch cannot be deleted", async () => {
  setRuntimeConfigSnapshot({});
  const root = tempDirs.make("openclaw-worktrees-removal-finalization-");
  const repoRoot = await initializeManagedWorktreeTestRepository(root);
  const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
  const service = new ManagedWorktreeService({ env });
  vi.spyOn(managedWorktrees, "remove").mockImplementation(service.remove.bind(service));
  const target = await service.create({ repoRoot, name: "locked-branch", ownerKind: "manual" });
  const requireGit = worktreeGit.requireGit;
  vi.spyOn(worktreeGit, "requireGit").mockImplementation(async (cwd, args, options) => {
    if (args[0] === "branch" && args[1] === "-d" && args.at(-1) === target.branch) {
      await fs.writeFile(path.join(repoRoot, ".git", `refs/heads/${target.branch}.lock`), "", {
        flag: "wx",
      });
    }
    return await requireGit(cwd, args, options);
  });

  const reply = await call("worktrees.remove", { id: target.id });

  expect(reply).toMatchObject([
    false,
    undefined,
    {
      code: "UNAVAILABLE",
      retryable: false,
      message: expect.stringMatching(
        /Worktree removal was recorded\. Finalization reported an error\.[\s\S]*cannot lock ref/,
      ),
    },
  ]);
  expect(getRegistryWorktree(env, target.id)).toMatchObject({
    removedAt: expect.any(Number),
    snapshotRef: expect.any(String),
  });
  await expect(fs.stat(target.path)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await git(repoRoot, "branch", "--list", target.branch)).toContain(target.branch);
});

describe("worktrees.remove/restore padded ids on live registry", () => {
  it("removes and restores through real Git + registry when ids are padded", async () => {
    setRuntimeConfigSnapshot({});
    const root = tempDirs.make("openclaw-worktrees-gateway-trim-");
    const repoRoot = await initializeManagedWorktreeTestRepository(root);
    const stateDir = path.join(root, "state");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const service = new ManagedWorktreeService({ env });
    vi.spyOn(managedWorktrees, "remove").mockImplementation(service.remove.bind(service));
    vi.spyOn(managedWorktrees, "restore").mockImplementation(service.restore.bind(service));

    const created = await service.create({
      repoRoot,
      name: "pad-remove",
      baseRef: "HEAD",
      ownerKind: "manual",
    });
    expect(getRegistryWorktree(env, created.id)?.removedAt).toBeUndefined();
    await fs.stat(created.path);

    for (const id of ["   ", "\t\n"]) {
      expect(await call("worktrees.remove", { id })).toEqual([
        false,
        undefined,
        { code: "UNAVAILABLE", message: `Error: unknown active worktree: ${id}`, retryable: false },
      ]);
      expect(await call("worktrees.restore", { id })).toMatchObject([
        false,
        undefined,
        { code: "UNAVAILABLE", details: { restoreReason: "restore-failed" } },
      ]);
    }

    await expect(
      service.remove({ id: ` ${created.id} `, reason: "manual-delete" }),
    ).rejects.toThrow(/unknown active worktree/);

    const removeResult = await call("worktrees.remove", {
      id: ` ${created.id} `,
    });
    expect(removeResult?.[0]).toBe(true);
    expect(removeResult?.[1]).toMatchObject({ removed: true });
    expect(getRegistryWorktree(env, created.id)?.removedAt).toEqual(expect.any(Number));
    await expect(fs.stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });

    const restoreResult = await call("worktrees.restore", { id: ` ${created.id} ` });
    expect(restoreResult?.[0]).toBe(true);
    expect(restoreResult?.[1]).toMatchObject({ id: created.id, path: created.path });
    expect(getRegistryWorktree(env, created.id)?.removedAt).toBeUndefined();
    expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
  });
});
