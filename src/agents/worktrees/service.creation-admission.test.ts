import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resetConfigRuntimeState } from "../../config/runtime-snapshot.js";
import { useStateDatabaseTempDirs } from "../../test-utils/state-database-temp-dirs.js";
import { git, initializeGitFixture } from "./git-fixture.test-support.js";
import { updateRegistryWorktree } from "./registry.js";
import { getRegistryWorktree } from "./registry.test-support.js";
import { rebindLiveWorktreeRepository } from "./service-preparation.js";
import { ManagedWorktreeService } from "./service.js";
import type { ManagedWorktreeCreationTarget } from "./types.js";

const directories = useStateDatabaseTempDirs();
afterEach(() => resetConfigRuntimeState());

it("admits the actual destination before creating, returning, or restoring a checkout", async () => {
  const root = directories.make("worktree-creation-admission-");
  const repoRoot = await fs.realpath(
    await initializeGitFixture(root, "repo", "README.md", "base\n"),
  );
  const owner = new ManagedWorktreeService({
    env: { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") },
    getConfig: () => ({ worktreeAcceleration: false }),
  });
  const checkoutCommit = await git(repoRoot, "rev-parse", "HEAD");
  const request = {
    repoRoot,
    name: "native-task",
    checkoutCommit,
    ownerKind: "manual" as const,
    ownerId: "native-task-owner",
    runSetupScript: false,
    provisionIgnoredFiles: false,
  };
  let target: ManagedWorktreeCreationTarget | undefined;
  const deny = vi.fn(async (candidate: ManagedWorktreeCreationTarget) => {
    target = candidate;
    throw new Error("host action denied");
  });
  await expect(owner.create({ ...request, admitCreation: deny })).rejects.toThrow(
    "host action denied",
  );
  expect(target).toMatchObject({ repoRoot, name: "native-task", ownerId: "native-task-owner" });
  await expect(fs.stat(target!.path)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await git(repoRoot, "for-each-ref", "--format=%(refname)", "refs/heads/openclaw/")).toBe(
    "",
  );

  const controller = new AbortController();
  const stopped = new Error("task stopped during admission");
  await expect(
    owner.create({
      ...request,
      name: "cancelled-task",
      ownerId: "cancelled-task-owner",
      signal: controller.signal,
      admitCreation: async () => controller.abort(stopped),
    }),
  ).rejects.toMatchObject({ code: "OPENCLAW_STATE_LEASE_ABORTED", cause: stopped });
  expect(await git(repoRoot, "for-each-ref", "--format=%(refname)", "refs/heads/openclaw/")).toBe(
    "",
  );

  const allow = vi.fn(async (candidate: ManagedWorktreeCreationTarget) => {
    expect(candidate).toEqual(target);
  });
  const created = await owner.create({ ...request, admitCreation: allow });
  expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
  await expect(owner.create({ ...request, admitCreation: deny })).rejects.toThrow(
    "host action denied",
  );
  const nameOnly = { ...request, name: "name-only", ownerId: undefined };
  await owner.create(nameOnly);
  await expect(owner.create({ ...nameOnly, admitCreation: deny })).rejects.toThrow(
    "host action denied",
  );
  target = {
    repoRoot: created.repoRoot,
    path: created.path,
    name: created.name,
    branch: created.branch,
    ownerKind: created.ownerKind,
    ownerId: created.ownerId,
  };
  await owner.remove({ id: created.id, reason: "admission regression snapshot" });
  await expect(owner.create({ ...request, admitCreation: deny })).rejects.toThrow(
    "host action denied",
  );
  await expect(fs.stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
  const restored = await owner.create({ ...request, admitCreation: allow });
  expect(restored.path).toBe(created.path);
  expect(await fs.readFile(path.join(restored.path, "README.md"), "utf8")).toBe("base\n");
});

it("does not persist a moved repository binding when creation admission refuses it", async () => {
  const root = directories.make("worktree-rebind-admission-");
  const repo = await fs.realpath(await initializeGitFixture(root, "repo", "README.md", "base\n"));
  const clone = path.join(root, "clone");
  await git(root, "clone", repo, clone);
  await git(repo, "config", "remote.origin.url", repo);
  const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
  const owner = new ManagedWorktreeService({
    env,
    getConfig: () => ({ worktreeAcceleration: false }),
  });
  const stale = await owner.resolveRepositoryIdentity(repo);
  const request = {
    repoRoot: clone,
    name: "rebound",
    ownerKind: "manual" as const,
    ownerId: "rebound-owner",
    baseRef: "HEAD",
    runSetupScript: false,
    provisionIgnoredFiles: false,
  };
  const created = await owner.create(request);
  await updateRegistryWorktree(env, created.id, {
    repositoryIdentity: { repoRoot: stale.repoRoot, repoFingerprint: stale.fingerprint },
  });
  await expect(
    rebindLiveWorktreeRepository(env, getRegistryWorktree(env, created.id)!, {
      admitCreation: async () => {
        throw new Error("rebind refused");
      },
    }),
  ).rejects.toThrow("rebind refused");
  expect(getRegistryWorktree(env, created.id)).toMatchObject({
    repoRoot: stale.repoRoot,
    repoFingerprint: stale.fingerprint,
  });
});

it("does not persist a moved repository binding when cleanup admission refuses it", async () => {
  const root = directories.make("worktree-cleanup-rebind-admission-");
  const repo = await fs.realpath(await initializeGitFixture(root, "repo", "README.md", "base\n"));
  const clone = path.join(root, "clone");
  await git(root, "clone", repo, clone);
  await git(repo, "config", "remote.origin.url", repo);
  const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
  const owner = new ManagedWorktreeService({
    env,
    getConfig: () => ({ worktreeAcceleration: false }),
  });
  const stale = await owner.resolveRepositoryIdentity(repo);
  const created = await owner.create({
    repoRoot: clone,
    name: "cleanup-rebound",
    ownerKind: "manual",
    ownerId: "cleanup-rebound-owner",
    baseRef: "HEAD",
    runSetupScript: false,
    provisionIgnoredFiles: false,
  });
  await updateRegistryWorktree(env, created.id, {
    repositoryIdentity: { repoRoot: stale.repoRoot, repoFingerprint: stale.fingerprint },
  });
  const admitRepositoryBinding = vi.fn(async (target) => {
    expect(target.repoRoot).toBe(await fs.realpath(clone));
    throw new Error("cleanup rebind refused");
  });
  await expect(owner.removeIfLossless(created.id, { admitRepositoryBinding })).rejects.toThrow(
    "cleanup rebind refused",
  );
  expect(admitRepositoryBinding).toHaveBeenCalledOnce();
  expect(getRegistryWorktree(env, created.id)).toMatchObject({
    repoRoot: stale.repoRoot,
    repoFingerprint: stale.fingerprint,
  });
  expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
});
