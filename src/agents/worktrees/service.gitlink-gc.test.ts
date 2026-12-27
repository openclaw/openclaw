import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { git } from "./git-fixture.test-support.js";
import { updateRegistryWorktree } from "./registry.js";
import { getRegistryWorktree } from "./registry.test-support.js";
import { ManagedWorktreeService } from "./service.js";
import {
  materializeManagedWorktreeFixtures,
  useManagedWorktreeTestRepository,
} from "./service.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  });
});
const initializeRepository = useManagedWorktreeTestRepository();
const makeService = (env: NodeJS.ProcessEnv) =>
  new ManagedWorktreeService({ env, getConfig: () => ({}) });

async function fixture() {
  const root = tempDirs.make("worktree-gitlink-gc-");
  const repo = await initializeRepository(root);
  const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
  const materialize = (names: string[]) =>
    materializeManagedWorktreeFixtures({
      env,
      repoRoot: repo,
      stateDir: env.OPENCLAW_STATE_DIR,
      now: 1,
      ownerKind: "session",
      names,
    });
  return { root, repo, env, materialize };
}

async function addGitlink(root: string, repo: string, options: { ignoreAll?: boolean } = {}) {
  const submoduleSource = path.join(root, "submodule-source");
  await fs.mkdir(submoduleSource, { recursive: true });
  await git(submoduleSource, "init", "-b", "main");
  await git(submoduleSource, "config", "user.name", "OpenClaw Test");
  await git(submoduleSource, "config", "user.email", "openclaw-test@example.invalid");
  await fs.writeFile(path.join(submoduleSource, "README.md"), "nested base\n");
  await git(submoduleSource, "add", "README.md");
  await git(submoduleSource, "commit", "-m", "initial");
  const gitlinkOid = (await git(submoduleSource, "rev-parse", "HEAD")).trim();
  if (options.ignoreAll) {
    await fs.writeFile(
      path.join(repo, ".gitmodules"),
      '[submodule "horizon-base"]\n\tpath = projects/horizon-base\n\turl = https://example.invalid/horizon-base\n\tignore = all\n',
    );
    await git(repo, "add", ".gitmodules");
  }
  await git(
    repo,
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${gitlinkOid},projects/horizon-base`,
  );
  await git(repo, "commit", "-m", "add gitlink");
  await git(repo, "push", "origin", "main");
  return { submoduleSource, gitlinkOid };
}

it("preserves gitlink data and retries GC once its checkout is empty", async () => {
  const { root, repo, env, materialize } = await fixture();
  await addGitlink(root, repo);
  const [record] = await materialize(["gitlink-retry"]);
  const gitlinkPath = path.join(record!.path, "projects/horizon-base");
  await fs.mkdir(gitlinkPath, { recursive: true });
  const localFile = path.join(gitlinkPath, "uncommitted.txt");
  await fs.writeFile(localFile, "nested work\n");

  await expect(makeService(env).remove({ id: record!.id, reason: "archive" })).rejects.toThrow(
    "nested git repositories cannot be snapshotted losslessly",
  );
  expect(getRegistryWorktree(env, record!.id)?.gcRetry).toMatchObject({
    stage: "nested-repository",
    attempts: 1,
    retryAt: null,
  });

  expect(await fs.readFile(localFile, "utf8")).toBe("nested work\n");
  await fs.rm(localFile);
  expect((await git(record!.path, "status", "--short")).trim()).toBe("");
  const emptyRetry = await makeService(env).gc({ retryDeferred: true });
  expect(emptyRetry.removed, JSON.stringify(emptyRetry)).toEqual([record!.id]);
});

it.each(["configured", "emptied"])(
  "preserves deinitialized submodule history when .gitmodules is %s",
  async (gitmodulesState) => {
    const { root, repo, env, materialize } = await fixture();
    const { submoduleSource } = await addGitlink(root, repo);
    const [record] = await materialize(["gitlink-deinitialized-history"]);
    const gitlinkPath = path.join(record!.path, "projects/horizon-base");
    await fs.writeFile(
      path.join(record!.path, ".gitmodules"),
      `[submodule "projects/horizon-base"]\n\tpath = projects/horizon-base\n\turl = ${submoduleSource}\n`,
    );
    await git(record!.path, "add", ".gitmodules");
    await git(record!.path, "commit", "-m", "configure private gitlink");
    await git(
      record!.path,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "update",
      "--init",
      "--",
      "projects/horizon-base",
    );
    await git(gitlinkPath, "config", "user.name", "OpenClaw Test");
    await git(gitlinkPath, "config", "user.email", "openclaw-test@example.invalid");
    await git(gitlinkPath, "checkout", "-b", "private");
    await fs.writeFile(path.join(gitlinkPath, "README.md"), "private history\n");
    await git(gitlinkPath, "add", "README.md");
    await git(gitlinkPath, "commit", "-m", "retain private submodule history");
    const privateHead = (await git(gitlinkPath, "rev-parse", "HEAD")).trim();
    const moduleGitDir = path.resolve(
      record!.path,
      await git(record!.path, "rev-parse", "--git-path", "modules/projects/horizon-base"),
    );

    await git(record!.path, "submodule", "deinit", "-f", "--", "projects/horizon-base");

    expect(await fs.readdir(gitlinkPath)).toEqual([]);
    expect(await git(moduleGitDir, "rev-parse", "refs/heads/private")).toBe(privateHead);
    if (gitmodulesState === "emptied") {
      await fs.writeFile(path.join(record!.path, ".gitmodules"), "");
      await git(record!.path, "add", ".gitmodules");
      await git(record!.path, "commit", "-m", "remove private gitlink mapping");
      expect((await git(record!.path, "status", "--short")).trim()).toBe("");
    }
    const removalResult = await makeService(env)
      .remove({ id: record!.id, reason: "archive" })
      .then(
        () => "removed",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
    const retainedPrivateHead = await git(moduleGitDir, "rev-parse", "refs/heads/private").catch(
      () => null,
    );
    expect(removalResult).toContain("nested git repositories cannot be snapshotted losslessly");
    expect(retainedPrivateHead).toBe(privateHead);
    expect(getRegistryWorktree(env, record!.id)?.gcRetry).toMatchObject({
      stage: "nested-repository",
      attempts: 1,
      retryAt: null,
    });
    expect(await git(moduleGitDir, "rev-parse", "refs/heads/private")).toBe(privateHead);
  },
);

it("preserves a staged gitlink update when removing an empty checkout", async () => {
  const { root, repo, env, materialize } = await fixture();
  const { submoduleSource } = await addGitlink(root, repo);
  const [record] = await materialize(["gitlink-staged-update"]);
  const gitlinkPath = path.join(record!.path, "projects/horizon-base");
  await fs.writeFile(path.join(submoduleSource, "README.md"), "nested update\n");
  await git(submoduleSource, "add", "README.md");
  await git(submoduleSource, "commit", "-m", "update");
  const updatedGitlinkOid = (await git(submoduleSource, "rev-parse", "HEAD")).trim();
  await fs.rm(gitlinkPath, { recursive: true, force: true });
  await fs.mkdir(gitlinkPath, { recursive: true });
  await git(
    record!.path,
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${updatedGitlinkOid},projects/horizon-base`,
  );

  await makeService(env).remove({ id: record!.id, reason: "archive" });
  const removed = getRegistryWorktree(env, record!.id);
  expect(removed?.snapshotRef).toBeDefined();
  expect(
    await git(repo, "ls-tree", removed!.snapshotRef!, "--", "projects/horizon-base"),
  ).toContain(updatedGitlinkOid);
  const restored = await makeService(env).restore({ id: record!.id });

  expect(await git(restored.path, "ls-files", "--stage", "--", "projects/horizon-base")).toContain(
    updatedGitlinkOid,
  );
});

it("preserves a staged gitlink deletion when removing an empty checkout", async () => {
  const { root, repo, env, materialize } = await fixture();
  await addGitlink(root, repo);
  const [record] = await materialize(["gitlink-staged-deletion"]);
  const gitlinkPath = path.join(record!.path, "projects/horizon-base");
  await fs.mkdir(gitlinkPath, { recursive: true });
  await git(record!.path, "rm", "--cached", "--force", "--", "projects/horizon-base");
  expect(await git(record!.path, "ls-files", "--stage", "--", "projects/horizon-base")).toBe("");

  await makeService(env).remove({ id: record!.id, reason: "archive" });
  const removed = getRegistryWorktree(env, record!.id);
  expect(removed?.snapshotRef).toBeDefined();
  expect(await git(repo, "ls-tree", removed!.snapshotRef!, "--", "projects/horizon-base")).toBe("");
  const restored = await makeService(env).restore({ id: record!.id });

  expect(await git(restored.path, "ls-files", "--stage", "--", "projects/horizon-base")).toBe("");
  expect(await git(restored.path, "diff", "--cached", "--name-status")).toContain(
    "D\tprojects/horizon-base",
  );
});

it("preserves a staged file that replaces a gitlink", async () => {
  const { root, repo, env, materialize } = await fixture();
  await addGitlink(root, repo);
  const [record] = await materialize(["gitlink-file-replacement"]);
  const gitlinkPath = path.join(record!.path, "projects/horizon-base");
  await fs.rm(gitlinkPath, { recursive: true, force: true });
  await fs.writeFile(gitlinkPath, "replacement file data\n");
  await git(record!.path, "add", "--force", "--", "projects/horizon-base");

  await makeService(env).remove({ id: record!.id, reason: "archive" });
  const removed = getRegistryWorktree(env, record!.id);
  expect(removed?.snapshotRef).toBeDefined();
  expect(await git(repo, "show", `${removed!.snapshotRef}:projects/horizon-base`)).toBe(
    "replacement file data",
  );
  const restored = await makeService(env).restore({ id: record!.id });

  expect(await fs.readFile(path.join(restored.path, "projects/horizon-base"), "utf8")).toBe(
    "replacement file data\n",
  );
});

it("preserves an unstaged file that replaces a deleted gitlink", async () => {
  const { root, repo, env, materialize } = await fixture();
  await addGitlink(root, repo);
  const [record] = await materialize(["gitlink-unstaged-file-replacement"]);
  const gitlinkPath = path.join(record!.path, "projects/horizon-base");
  await fs.rm(gitlinkPath, { recursive: true, force: true });
  await fs.writeFile(gitlinkPath, "untracked replacement file data\n");
  await git(record!.path, "rm", "--cached", "--force", "--", "projects/horizon-base");

  await makeService(env).remove({ id: record!.id, reason: "archive" });
  const removed = getRegistryWorktree(env, record!.id);
  expect(removed?.snapshotRef).toBeDefined();
  expect(await git(repo, "show", `${removed!.snapshotRef}:projects/horizon-base`)).toBe(
    "untracked replacement file data",
  );
  const restored = await makeService(env).restore({ id: record!.id });

  expect(await fs.readFile(path.join(restored.path, "projects/horizon-base"), "utf8")).toBe(
    "untracked replacement file data\n",
  );
});

it("keeps deletions from ordinary v2026.12.11 snapshots unstaged", async () => {
  const { root, repo, env, materialize } = await fixture();
  await addGitlink(root, repo);
  const [record] = await materialize(["gitlink-legacy-snapshot"]);
  const gitlinkPath = path.join(record!.path, "projects/horizon-base");
  await fs.mkdir(gitlinkPath, { recursive: true });
  await git(record!.path, "rm", "--cached", "--force", "--", "projects/horizon-base");

  await makeService(env).remove({ id: record!.id, reason: "archive" });
  const removed = getRegistryWorktree(env, record!.id)!;
  const snapshotCommit = (await git(repo, "rev-parse", removed.snapshotRef!)).trim();
  const legacyRef = `refs/openclaw/snapshots/${record!.id}`;
  await git(repo, "update-ref", legacyRef, snapshotCommit);
  await git(repo, "update-ref", "-d", removed.snapshotRef!);
  await updateRegistryWorktree(env, record!.id, { snapshotRef: legacyRef });

  const restored = await makeService(env).restore({ id: record!.id });

  expect(await git(restored.path, "diff", "--name-status", "--", "projects/horizon-base")).toBe(
    "D\tprojects/horizon-base",
  );
  expect(
    await git(restored.path, "diff", "--cached", "--name-status", "--", "projects/horizon-base"),
  ).toBe("");
});

it("preserves a staged gitlink update when .gitmodules ignores submodule changes", async () => {
  const { root, repo, env, materialize } = await fixture();
  const { submoduleSource, gitlinkOid } = await addGitlink(root, repo, { ignoreAll: true });
  const [record] = await materialize(["gitlink-ignored-update"]);
  const gitlinkPath = path.join(record!.path, "projects/horizon-base");
  await fs.writeFile(path.join(submoduleSource, "README.md"), "ignored update\n");
  await git(submoduleSource, "add", "README.md");
  await git(submoduleSource, "commit", "-m", "update ignored gitlink");
  const updatedGitlinkOid = (await git(submoduleSource, "rev-parse", "HEAD")).trim();
  await fs.rm(gitlinkPath, { recursive: true, force: true });
  await fs.mkdir(gitlinkPath, { recursive: true });
  await git(
    record!.path,
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${updatedGitlinkOid},projects/horizon-base`,
  );
  await fs.writeFile(path.join(record!.path, "snapshot-trigger.txt"), "dirty worktree\n");

  await makeService(env).remove({ id: record!.id, reason: "archive" });
  const removed = getRegistryWorktree(env, record!.id);
  expect(removed?.snapshotRef).toBeDefined();
  expect(
    await git(repo, "ls-tree", removed!.snapshotRef!, "--", "projects/horizon-base"),
  ).toContain(updatedGitlinkOid);
  const restored = await makeService(env).restore({ id: record!.id });

  const restoredGitlink = await git(
    restored.path,
    "ls-files",
    "--stage",
    "--",
    "projects/horizon-base",
  );
  expect(restoredGitlink).toContain(updatedGitlinkOid);
  expect(restoredGitlink).not.toContain(gitlinkOid);
  expect(await fs.readFile(path.join(restored.path, "snapshot-trigger.txt"), "utf8")).toBe(
    "dirty worktree\n",
  );
});

it("defers removal when a gitlink has unresolved index stages", async () => {
  const { root, repo, env, materialize } = await fixture();
  const { submoduleSource, gitlinkOid } = await addGitlink(root, repo);
  const [record] = await materialize(["gitlink-unmerged"]);
  const base = (await git(record!.path, "rev-parse", "HEAD")).trim();

  await fs.writeFile(path.join(submoduleSource, "README.md"), "left gitlink\n");
  await git(submoduleSource, "add", "README.md");
  await git(submoduleSource, "commit", "-m", "left gitlink");
  const leftOid = (await git(submoduleSource, "rev-parse", "HEAD")).trim();
  await git(submoduleSource, "reset", "--hard", gitlinkOid);
  await fs.writeFile(path.join(submoduleSource, "README.md"), "right gitlink\n");
  await git(submoduleSource, "add", "README.md");
  await git(submoduleSource, "commit", "-m", "right gitlink");
  const rightOid = (await git(submoduleSource, "rev-parse", "HEAD")).trim();

  await git(record!.path, "checkout", "-b", "gitlink-left");
  await git(record!.path, "update-index", "--cacheinfo", `160000,${leftOid},projects/horizon-base`);
  await git(record!.path, "commit", "-m", "left gitlink");
  await git(record!.path, "checkout", "-b", "gitlink-right", base);
  await git(
    record!.path,
    "update-index",
    "--cacheinfo",
    `160000,${rightOid},projects/horizon-base`,
  );
  await git(record!.path, "commit", "-m", "right gitlink");
  await git(record!.path, "checkout", "gitlink-left");
  await expect(git(record!.path, "merge", "gitlink-right")).rejects.toBeDefined();

  const unresolved = await git(record!.path, "ls-files", "--stage", "--", "projects/horizon-base");
  expect(unresolved).toMatch(/ 1\tprojects\/horizon-base/u);
  expect(unresolved).toMatch(/ 2\tprojects\/horizon-base/u);
  expect(unresolved).toMatch(/ 3\tprojects\/horizon-base/u);
  await expect(makeService(env).remove({ id: record!.id, reason: "archive" })).rejects.toThrow(
    "nested git repositories cannot be snapshotted losslessly",
  );
  expect(getRegistryWorktree(env, record!.id)?.gcRetry?.stage).toBe("nested-repository");
  expect(await fs.stat(record!.path)).toBeDefined();
});

it("preserves a materialized nested Git checkout at a gitlink", async () => {
  const { root, repo, env, materialize } = await fixture();
  await addGitlink(root, repo);
  const [record] = await materialize(["gitlink-nested-repository"]);
  const gitlinkPath = path.join(record!.path, "projects/horizon-base");
  await fs.mkdir(gitlinkPath, { recursive: true });
  await git(gitlinkPath, "init", "-b", "main");
  const nestedFile = path.join(gitlinkPath, "nested.txt");
  await fs.writeFile(nestedFile, "nested repository data\n");

  await expect(makeService(env).remove({ id: record!.id, reason: "archive" })).rejects.toThrow(
    "nested git repositories cannot be snapshotted losslessly",
  );
  expect(await fs.readFile(nestedFile, "utf8")).toBe("nested repository data\n");
});
