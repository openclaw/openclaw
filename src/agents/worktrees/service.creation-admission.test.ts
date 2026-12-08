import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resetConfigRuntimeState } from "../../config/runtime-snapshot.js";
import { useStateDatabaseTempDirs } from "../../test-utils/state-database-temp-dirs.js";
import { git, initializeGitFixture } from "./git-fixture.test-support.js";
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
  // Name lookup and owner lookup are separate reuse routes through the same owner.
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
