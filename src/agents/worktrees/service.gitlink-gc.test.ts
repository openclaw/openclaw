import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { git } from "./git-fixture.test-support.js";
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

async function addGitlink(root: string, repo: string) {
  const submoduleSource = path.join(root, "submodule-source");
  await fs.mkdir(submoduleSource, { recursive: true });
  await git(submoduleSource, "init", "-b", "main");
  await git(submoduleSource, "config", "user.name", "OpenClaw Test");
  await git(submoduleSource, "config", "user.email", "openclaw-test@example.invalid");
  await fs.writeFile(path.join(submoduleSource, "README.md"), "nested base\n");
  await git(submoduleSource, "add", "README.md");
  await git(submoduleSource, "commit", "-m", "initial");
  const gitlinkOid = (await git(submoduleSource, "rev-parse", "HEAD")).trim();
  await git(
    repo,
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${gitlinkOid},projects/horizon-base`,
  );
  await git(repo, "commit", "-m", "add gitlink");
  await git(repo, "push", "origin", "main");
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
