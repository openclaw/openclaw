import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import * as gitExec from "../../infra/git-exec.js";
import * as commands from "../../process/exec-runner.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { useStateDatabaseTempDirs } from "../../test-utils/state-database-temp-dirs.js";
import { withWorktreeAllocationLease } from "./allocation.js";
import { collectOrphanWorktreeBranches } from "./orphan-branches.js";
import { reservePendingWorktree } from "./pending-slots.js";
import { updateRegistryWorktree } from "./registry.js";
import { resolveRepository } from "./repository-paths.js";
import { withWorktreeRunEnd } from "./run-end-lifecycle.js";
import { ManagedWorktreeService } from "./service.js";
import {
  git,
  makeWorktreeRecord,
  materializeManagedWorktreeFixture,
  useManagedWorktreeTestRepository,
  waitForRetiredCheckoutCleanup,
} from "./service.test-support.js";

describe("managed orphan branch cleanup", () => {
  const initializeRepository = useManagedWorktreeTestRepository();
  const temps = useStateDatabaseTempDirs();
  let repo: string;
  let env: NodeJS.ProcessEnv;
  let service: ManagedWorktreeService;
  let repoFingerprint: string;
  beforeEach(async () => {
    const root = temps.make("openclaw-orphan-branches-");
    repo = await initializeRepository(root);
    repoFingerprint = (await resolveRepository(repo)).fingerprint;
    env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
    service = new ManagedWorktreeService({
      env,
      getConfig: () => ({ worktreeAcceleration: false }),
    });
  });
  const materialize = (name: string, ownerKind: "manual" | "session" = "manual") =>
    materializeManagedWorktreeFixture({
      env,
      repoRoot: repo,
      repoFingerprint,
      stateDir: env.OPENCLAW_STATE_DIR!,
      name,
      ownerKind,
      now: Date.now(),
    });
  const prune = (dryRun = false) =>
    withWorktreeRunEnd(env, () =>
      collectOrphanWorktreeBranches({ repoRoot: repo, dryRun, env, commitGuard: () => {} }),
    );

  it("deletes only unowned managed branches, previews safely and reports retryable failures", async () => {
    const attached = await materialize("attached");
    const detached = await materialize("detached");
    await git(repo, "worktree", "remove", detached.path);
    const recovery = await materialize("recovery");
    await service.remove({ id: recovery.id, reason: "archive" });
    await git(repo, "branch", recovery.branch);
    const pending = makeWorktreeRecord(repo, "pending", {
      path: path.join(env.OPENCLAW_STATE_DIR!, "pending"),
      branch: "openclaw/pending",
    });
    await withWorktreeAllocationLease({ env, id: pending.id }, (guard) =>
      reservePendingWorktree(env, pending, guard.workerAuthority),
    );
    for (const branch of [pending.branch, "openclaw/orphan", "openclaw/locked", "fix/unmanaged"]) {
      await git(repo, "branch", branch);
    }
    const unknown = "refs/openclaw/removals/unregistered";
    await git(repo, "update-ref", unknown, "HEAD");
    expect((await prune()).branches.every((branch) => branch.outcome === "preserved")).toBe(true);
    await git(repo, "update-ref", "-d", unknown);
    vi.stubEnv("GIT_DIR", "/missing-inherited-repository");
    let preview;
    try {
      preview = await prune(true);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(
      preview.branches
        .filter((branch) => branch.outcome === "would-delete")
        .map((branch) => branch.branch),
    ).toEqual(["openclaw/locked", "openclaw/orphan"]);
    expect(await git(repo, "rev-parse", "openclaw/orphan")).toBeTruthy();
    const lock = path.join(repo, ".git/refs/heads/openclaw/locked.lock");
    await fs.writeFile(lock, "", { flag: "wx" });
    try {
      expect((await prune()).branches).toEqual(
        expect.arrayContaining([
          { branch: "openclaw/orphan", outcome: "failed", reason: expect.stringContaining("lock") },
          { branch: "openclaw/locked", outcome: "failed", reason: expect.stringContaining("lock") },
        ]),
      );
    } finally {
      await fs.unlink(lock);
    }
    expect((await service.gc()).failedCount).toBe(0);
    expect(await git(repo, "branch", "--list", "openclaw/locked")).toBe("");
    expect(
      (await git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads")).split("\n"),
    ).toEqual([
      "fix/unmanaged",
      "main",
      attached.branch,
      detached.branch,
      pending.branch,
      recovery.branch,
    ]);
  });

  const expiredSnapshotWithStrayBranch = async (retainAttached: boolean) => {
    if (retainAttached) {
      await materialize("attached");
    }
    const recoveryRefs = () => git(repo, "for-each-ref", "--format=%(refname)", "refs/openclaw/");
    const baseline = await recoveryRefs();
    const expired = await materialize("expired");
    await service.remove({ id: expired.id, reason: "archive" });
    await updateRegistryWorktree(env, expired.id, {
      removedAt: Date.now() - 31 * 24 * 60 * 60 * 1000 - 1,
    });
    await closeOpenClawStateDatabaseAsync();
    expect(await recoveryRefs()).not.toBe(baseline);
    await git(repo, "branch", "openclaw/orphan");
    const writable = new ManagedWorktreeService({
      env,
      getConfig: () => ({
        worktreeAcceleration: false,
        agents: {
          entries: {
            main: { workspace: repo, sandbox: { mode: "all", workspaceAccess: "rw" } },
          },
        },
      }),
    });
    const execute = vi.spyOn(gitExec, "executeGitCommand");
    const inventoried = () =>
      execute.mock.calls.some(
        ([cwd, args]) =>
          path.resolve(cwd) === path.resolve(repo) && args.includes("refs/heads/openclaw/"),
      );
    return { recoveryRefs, baseline, writable, inventoried };
  };

  it("skips automatic branch inventory but retires expired snapshots in a source a sandbox can write", async () => {
    const { recoveryRefs, baseline, writable, inventoried } =
      await expiredSnapshotWithStrayBranch(true);

    expect((await writable.gc({ automatic: true })).snapshotsPruned).toBe(1);
    expect(await recoveryRefs()).toBe(baseline);
    expect(inventoried()).toBe(false);
    expect(await git(repo, "branch", "--list", "openclaw/orphan")).toBe("openclaw/orphan");

    await writable.gc();
    expect(inventoried()).toBe(true);
    expect(await git(repo, "branch", "--list", "openclaw/orphan")).toBe("");
  });

  it("cleans stray branches before retiring the last expired record of a source a sandbox can write", async () => {
    const { recoveryRefs, baseline, writable, inventoried } =
      await expiredSnapshotWithStrayBranch(false);

    expect((await writable.gc({ automatic: true })).snapshotsPruned).toBe(1);
    expect(await recoveryRefs()).toBe(baseline);
    expect(inventoried()).toBe(true);
    expect(await git(repo, "branch", "--list", "openclaw/orphan")).toBe("");
  });

  it("revalidates caller authority after awaited Git admission", async () => {
    await git(repo, "branch", "openclaw/late");
    const reached = createDeferred();
    const resume = createDeferred();
    const execute = gitExec.executeGitCommand;
    vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (...args) => {
      if (args[1][0] === "branch" && args[1][1] === "-D") {
        reached.resolve();
        await resume.promise;
      }
      return execute(...args);
    });
    const native = vi.spyOn(commands, "runCommandWithTimeout");
    let current = true;
    const cleanup = collectOrphanWorktreeBranches({
      env,
      repoRoot: repo,
      commitGuard: () => {
        if (!current) {
          throw new Error("caller authority ended");
        }
      },
    });
    await reached.promise;
    current = false;
    resume.resolve();
    await expect(cleanup).rejects.toThrow();
    expect(native.mock.calls.some(([args]) => args.includes("branch") && args.includes("-D"))).toBe(
      false,
    );
    expect(await git(repo, "branch", "--list", "openclaw/late")).toBe("openclaw/late");
  });

  it("loads and restores a v2026.11.2 recovery row without branch-cleanup metadata", async () => {
    const id = "stable-recovery";
    const branch = `openclaw/${id}`;
    const snapshotRef = `refs/openclaw/snapshots/${id}`;
    const checkout = path.join(env.OPENCLAW_STATE_DIR!, "worktrees", repoFingerprint, id);
    await git(repo, "branch", branch);
    const snapshot = await git(
      repo,
      "commit-tree",
      "HEAD^{tree}",
      "-p",
      "HEAD",
      "-m",
      "OpenClaw worktree snapshot: stable fixture",
    );
    await git(repo, "update-ref", snapshotRef, snapshot);
    const { db } = openOpenClawStateDatabase({ env });
    db.prepare(`INSERT INTO worktrees
      (id, repo_fingerprint, repo_root, path, branch, base_ref, owner_kind,
       owner_id, snapshot_ref, provisioned_paths_json, created_at, last_active_at,
       removed_at, run_end_cleanup_json, gc_protection_json)
      VALUES (?, ?, ?, ?, ?, 'main', 'manual', NULL, ?, '[]', 1, 1, ?, NULL, NULL)`).run(
      id,
      repoFingerprint,
      repo,
      checkout,
      branch,
      snapshotRef,
      Date.now(),
    );
    await closeOpenClawStateDatabaseAsync();
    expect((await prune(true)).branches).toContainEqual({
      branch,
      outcome: "preserved",
      reason: "registry or pending recovery owner",
    });
    const restored = await service.restore({ id });
    expect(await fs.readFile(path.join(restored.path, "README.md"), "utf8")).toBe("base\n");
    await service.remove({ id, reason: "archive" });
    await git(repo, "branch", branch);
    await updateRegistryWorktree(env, id, { removedAt: Date.now() - 31 * 24 * 60 * 60 * 1000 });
    await closeOpenClawStateDatabaseAsync();
    expect((await service.gc()).snapshotsPruned).toBe(1);
    expect(await git(repo, "branch", "--list", branch)).toBe("");
    expect(await git(repo, "for-each-ref", "--format=%(refname)", snapshotRef)).toBe("");
  });

  it("keeps refs bounded through removal and recovery expiry churn", async () => {
    const refs = () => git(repo, "for-each-ref", "--format=%(refname)");
    const before = await refs();
    for (let index = 0; index < 3; index++) {
      const record = await materialize(`churn-${index}`);
      await service.remove({ id: record.id, reason: "archive" });
      expect(await git(repo, "branch", "--list", record.branch)).toBe("");
      await waitForRetiredCheckoutCleanup(record);
      await updateRegistryWorktree(env, record.id, {
        removedAt: Date.now() - 31 * 24 * 60 * 60 * 1000 - 1,
      });
    }
    expect((await refs()).split("\n").length).toBe(before.split("\n").length + 3);
    const result = await service.gc();
    expect(result.snapshotsPruned, JSON.stringify(result)).toBe(3);
    expect(await refs()).toBe(before);
  });

  it("retains recovery ownership while an orphan's checkout files survive", async () => {
    const record = await materialize("missing-gitdir", "session");
    const gitdir = await git(record.path, "rev-parse", "--absolute-git-dir");
    await fs.rm(gitdir, { recursive: true });
    await fs.writeFile(path.join(record.path, "unique.txt"), "unrecovered work\n");
    await updateRegistryWorktree(env, record.id, { lastActiveAt: 1 });
    expect((await service.gc({ readOwnerState: () => "retired" })).orphansRetired).toBe(1);
    await updateRegistryWorktree(env, record.id, {
      removedAt: Date.now() - 31 * 24 * 60 * 60 * 1000 - 1,
    });
    const expired = await service.gc();
    expect(expired.snapshotsPruned).toBe(0);
    expect(expired.issues).toContainEqual(
      expect.objectContaining({
        outcome: "deferred",
        reason: expect.stringContaining("recovery and branch preserved"),
      }),
    );
    expect((await prune()).branches).toContainEqual(
      expect.objectContaining({ branch: record.branch, outcome: "preserved" }),
    );
    expect(await fs.readFile(path.join(record.path, "unique.txt"), "utf8")).toBe(
      "unrecovered work\n",
    );
    expect(await git(repo, "branch", "--list", record.branch)).toBe(record.branch);
  });
});
