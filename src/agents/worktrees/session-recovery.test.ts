import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { useStateDatabaseTempDirs } from "../../test-utils/state-database-temp-dirs.js";
import { git } from "./git-fixture.test-support.js";
import { deleteRegistryWorktree, insertRegistryWorktree } from "./registry.js";
import { getRegistryWorktree } from "./registry.test-support.js";
import { ManagedWorktreeService } from "./service.js";
import { useManagedWorktreeTestRepository } from "./service.test-support.js";
import {
  reconcileSessionWorktreeAvailability,
  sessionWorktreeAvailability,
} from "./session-lifecycle.js";
import { registerAuthorizedHostWorktreeSource } from "./source-owner.js";

const directories = useStateDatabaseTempDirs();
const initialize = useManagedWorktreeTestRepository();

describe("missing session worktree registry recovery", () => {
  it.each(["other", "detached"])("rejects a lost registry checkout with %s HEAD", async (head) => {
    const root = directories.make("openclaw-recovery-head-");
    const repoRoot = await initialize(root);
    const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
    const service = new ManagedWorktreeService({
      env,
      getConfig: () => ({ worktreeAcceleration: false }),
    });
    const sessionKey = "agent:main:dashboard:changed-head";
    const created = await service.create({
      repoRoot,
      source: await registerAuthorizedHostWorktreeSource({ env, repoRoot, assertCurrent() {} }),
      name: "changed-head",
      baseRef: "HEAD",
      ownerKind: "session",
      ownerId: sessionKey,
    });
    await git(
      created.path,
      "switch",
      ...(head === "detached" ? ["--detach", "HEAD"] : ["-c", "other"]),
    );
    await deleteRegistryWorktree(env, created.id);
    const observation = await reconcileSessionWorktreeAvailability(undefined, env, () => {}, {
      sessionKey,
      binding: { id: created.id, branch: created.branch, repoRoot: created.repoRoot },
    });
    expect(sessionWorktreeAvailability(observation, sessionKey)).toBe("unavailable");
    expect(getRegistryWorktree(env, created.id)).toBeUndefined();
    expect(await git(created.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(
      head === "detached" ? "HEAD" : "other",
    );
  });
  it("reconciles and re-adopts an existing managed checkout when its registry row is missing without losing local edits", async () => {
    const root = directories.make("openclaw-missing-record-adopt-");
    const repoRoot = await initialize(root);
    const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
    const service = new ManagedWorktreeService({
      env,
      getConfig: () => ({ worktreeAcceleration: false }),
    });
    const sessionKey = "agent:main:dashboard:adopt-existing";
    const created = await service.create({
      repoRoot,
      source: await registerAuthorizedHostWorktreeSource({ env, repoRoot, assertCurrent() {} }),
      name: "adopt-existing",
      baseRef: "HEAD",
      ownerKind: "session",
      ownerId: sessionKey,
    });
    const localWork = path.join(created.path, "local-edits.txt");
    await fs.writeFile(localWork, "unsaved user work\n");

    await deleteRegistryWorktree(env, created.id);
    expect(getRegistryWorktree(env, created.id)).toBeUndefined();

    const observation = await reconcileSessionWorktreeAvailability(undefined, env, () => {}, {
      sessionKey,
      binding: { id: created.id, branch: created.branch, repoRoot: created.repoRoot },
      createdAt: created.createdAt,
      updatedAt: created.lastActiveAt,
    });

    expect(sessionWorktreeAvailability(observation, sessionKey)).toBe("ready");
    expect(observation.record).toMatchObject({
      id: created.id,
      path: created.path,
      branch: created.branch,
      repoRoot: created.repoRoot,
      ownerKind: "session",
      ownerId: sessionKey,
    });
    expect(observation.record?.removedAt).toBeUndefined();
    expect(getRegistryWorktree(env, created.id)).toMatchObject({
      id: created.id,
      path: created.path,
      branch: created.branch,
    });
    expect(await fs.readFile(localWork, "utf8")).toBe("unsaved user work\n");
    // A missing ledger is not evidence that this checkout had no provisioned files.
    await expect(service.remove({ id: created.id, reason: "test-cleanup" })).rejects.toThrow(
      /ledger is unavailable/,
    );
    expect(await fs.readFile(localWork, "utf8")).toBe("unsaved user work\n");
  });

  it("classifies a missing record with a missing directory and valid source repo as removed-fresh and restores a real fresh checkout", async () => {
    const root = directories.make("openclaw-missing-record-fresh-");
    const repoRoot = await initialize(root);
    const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
    const service = new ManagedWorktreeService({
      env,
      getConfig: () => ({ worktreeAcceleration: false }),
    });
    const sessionKey = "agent:main:dashboard:missing-fresh";
    const created = await service.create({
      repoRoot,
      source: await registerAuthorizedHostWorktreeSource({ env, repoRoot, assertCurrent() {} }),
      name: "missing-fresh",
      baseRef: "HEAD",
      ownerKind: "session",
      ownerId: sessionKey,
    });
    await fs.writeFile(path.join(created.path, "committed.txt"), "branch commit\n");
    await git(created.path, "add", "committed.txt");
    await git(created.path, "commit", "-m", "save branch commit");

    // Case 2a: Directory removed while recorded branch remains in source repo.
    await git(repoRoot, "worktree", "remove", "--", created.path);
    await deleteRegistryWorktree(env, created.id);
    expect(getRegistryWorktree(env, created.id)).toBeUndefined();
    await expect(fs.access(created.path)).rejects.toMatchObject({ code: "ENOENT" });

    const target = {
      sessionKey,
      binding: { id: created.id, branch: created.branch, repoRoot: created.repoRoot },
      createdAt: created.createdAt,
      updatedAt: created.lastActiveAt,
    };

    const observation = await reconcileSessionWorktreeAvailability(
      undefined,
      env,
      () => {},
      target,
    );
    expect(sessionWorktreeAvailability(observation, sessionKey)).toBe("removed-fresh");
    expect(observation.record).toBeUndefined();

    const restoredFromBranch = await service.restore({ id: created.id, sessionRecovery: target });
    expect(restoredFromBranch).toMatchObject({
      id: created.id,
      path: created.path,
      branch: created.branch,
      repoRoot: created.repoRoot,
      ownerKind: "session",
      ownerId: sessionKey,
    });
    expect(restoredFromBranch.removedAt).toBeUndefined();
    expect(getRegistryWorktree(env, created.id)?.removedAt).toBeUndefined();
    expect(await fs.readFile(path.join(restoredFromBranch.path, "committed.txt"), "utf8")).toBe(
      "branch commit\n",
    );

    // No checkout, branch, or saved snapshot remains. Only here is HEAD a fresh start.
    await git(repoRoot, "worktree", "remove", "--", created.path);
    await git(repoRoot, "branch", "-D", created.branch);
    await deleteRegistryWorktree(env, created.id);
    const freshObservation = await reconcileSessionWorktreeAvailability(
      undefined,
      env,
      () => {},
      target,
    );
    expect(sessionWorktreeAvailability(freshObservation, sessionKey)).toBe("removed-fresh");
    const restoredFromHead = await service.restore({ id: created.id, sessionRecovery: target });
    expect(restoredFromHead.removedAt).toBeUndefined();
    expect(await fs.readFile(path.join(restoredFromHead.path, "README.md"), "utf8")).toBe("base\n");
  });

  it("does not offer a checkout over an occupied destination or ignore a surviving snapshot", async () => {
    const root = directories.make("openclaw-recovery-snapshot-");
    const repoRoot = await initialize(root);
    const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
    const service = new ManagedWorktreeService({
      env,
      getConfig: () => ({ worktreeAcceleration: false }),
    });
    const sessionKey = "agent:main:dashboard:saved";
    const created = await service.create({
      repoRoot,
      source: await registerAuthorizedHostWorktreeSource({ env, repoRoot, assertCurrent() {} }),
      name: "saved",
      baseRef: "HEAD",
      ownerKind: "session",
      ownerId: sessionKey,
    });
    const target = {
      sessionKey,
      binding: { id: created.id, branch: created.branch, repoRoot },
    };
    await fs.writeFile(path.join(created.path, "draft.txt"), "only in snapshot\n");
    await service.remove({ id: created.id, reason: "test-cleanup" });
    const removed = getRegistryWorktree(env, created.id)!;
    const snapshot = removed.snapshotRef;
    expect(snapshot).toBeTruthy();
    await deleteRegistryWorktree(env, created.id);
    expect(await git(repoRoot, "show", snapshot + ":draft.txt")).toBe("only in snapshot");
    await fs.mkdir(created.path, { recursive: true });
    const occupant = path.join(created.path, "occupied.txt");
    await fs.writeFile(occupant, "keep me");
    const observe = async () =>
      sessionWorktreeAvailability(
        await reconcileSessionWorktreeAvailability(undefined, env, () => {}, target),
        sessionKey,
      );
    expect(await observe()).toBe("unavailable");
    await expect(service.restore({ id: created.id, sessionRecovery: target })).rejects.toThrow();
    expect(await fs.readFile(occupant, "utf8")).toBe("keep me");
    await fs.unlink(occupant);
    // A Git ref cannot describe provisioned files stored only in the lost registry.
    // Keep it intact for recovery rather than reporting a complete or fresh checkout.
    expect(await observe()).toBe("unavailable");
    await expect(service.restore({ id: created.id, sessionRecovery: target })).rejects.toThrow(
      /saved snapshot/i,
    );
    expect(getRegistryWorktree(env, created.id)).toBeUndefined();
    expect(await git(repoRoot, "show", snapshot + ":draft.txt")).toBe("only in snapshot");
    // Restoring the original registry record from backup makes normal recovery possible.
    await insertRegistryWorktree(env, removed, { provisionedPaths: [] });
    await service.restore({ id: created.id });
    expect(await fs.readFile(path.join(created.path, "draft.txt"), "utf8")).toBe(
      "only in snapshot\n",
    );
  });

  it("classifies a missing record with no checkout and no source repo as unavailable instead of removed-fresh", async () => {
    const root = directories.make("openclaw-missing-record-unavailable-");
    const repoRoot = await initialize(root);
    const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
    const service = new ManagedWorktreeService({
      env,
      getConfig: () => ({ worktreeAcceleration: false }),
    });
    const sessionKey = "agent:main:dashboard:missing-unavailable";
    const created = await service.create({
      repoRoot,
      source: await registerAuthorizedHostWorktreeSource({ env, repoRoot, assertCurrent() {} }),
      name: "missing-unavailable",
      baseRef: "HEAD",
      ownerKind: "session",
      ownerId: sessionKey,
    });

    await service.remove({ id: created.id, reason: "test-cleanup" });
    await deleteRegistryWorktree(env, created.id);
    await fs.rm(repoRoot, { recursive: true, force: true });

    const target = {
      sessionKey,
      binding: { id: created.id, branch: created.branch, repoRoot: created.repoRoot },
      createdAt: created.createdAt,
      updatedAt: created.lastActiveAt,
    };

    const observation = await reconcileSessionWorktreeAvailability(
      undefined,
      env,
      () => {},
      target,
    );
    expect(sessionWorktreeAvailability(observation, sessionKey)).toBe("unavailable");
    expect(observation.record).toBeUndefined();

    await expect(service.restore({ id: created.id, sessionRecovery: target })).rejects.toThrow(
      /no trusted Git source/i,
    );
    expect(getRegistryWorktree(env, created.id)).toBeUndefined();
  });

  it("never adopts an unmanaged checkout outside the managed worktrees root", async () => {
    const root = directories.make("openclaw-missing-record-unmanaged-");
    const repoRoot = await initialize(root);
    const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
    const foreignPath = path.join(root, "foreign-checkout");
    await registerAuthorizedHostWorktreeSource({ env, repoRoot, assertCurrent() {} });
    await git(repoRoot, "worktree", "add", "-b", "openclaw/foreign-branch", foreignPath, "HEAD");

    const target = {
      sessionKey: "agent:main:dashboard:foreign",
      binding: { id: "missing-foreign-id", branch: "openclaw/foreign-branch", repoRoot },
    };

    const observation = await reconcileSessionWorktreeAvailability(
      undefined,
      env,
      () => {},
      target,
    );
    expect(observation.record).toBeUndefined();
    expect(sessionWorktreeAvailability(observation, target.sessionKey)).toBe("unavailable");
    expect(getRegistryWorktree(env, target.binding.id)).toBeUndefined();
  });
});
