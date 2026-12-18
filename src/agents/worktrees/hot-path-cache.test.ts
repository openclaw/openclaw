import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as commandRunner from "../../process/exec.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { withWorktreeGitConfig } from "./checkout-git-config.js";
import {
  readCachedWorktreeAutoSetupMerge,
  resolveWorktreeCheckoutKey,
} from "./checkout-policy-key.js";
import { readWorktreeGitInventory } from "./service-preparation.js";
import { git, useManagedWorktreeTestRepository } from "./service.test-support.js";

describe("worktree hot-path caching and O(1) inventory", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  const createRepo = useManagedWorktreeTestRepository();

  beforeEach(() => {
    const envRoot = tempDirs.make("openclaw-hot-path-env-");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_ATTR_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(envRoot, "gitconfig"));
  });

  afterEach(async () => {
    await drainGlobalSingletonLifecycleState();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("caches checkout policy across interleaved repositories and invalidates on config edit", async () => {
    const repoA = await createRepo(tempDirs.make("openclaw-hot-path-a-"));
    const repoB = await createRepo(tempDirs.make("openclaw-hot-path-b-"));
    await git(repoA, "config", "core.autocrlf", "false");
    await git(repoA, "config", "branch.autoSetupMerge", "always");
    await git(repoB, "config", "core.autocrlf", "true");
    await git(repoB, "config", "branch.autoSetupMerge", "false");

    const commitA = await git(repoA, "rev-parse", "HEAD");
    const commitB = await git(repoB, "rev-parse", "HEAD");
    const commonA = path.join(repoA, ".git");
    const commonB = path.join(repoB, ".git");

    let configCallsA = 0;
    let configCallsB = 0;

    const resolveKey = async (
      repo: string,
      commonDir: string,
      commit: string,
      onCall: () => void,
    ) =>
      await withWorktreeGitConfig(repo, false, {}, async (policyGit) => {
        const wrapped = {
          ...policyGit,
          require: async (...args: Parameters<typeof policyGit.require>) => {
            if (args[1][0] === "config") {
              onCall();
            }
            return await policyGit.require(...args);
          },
        };
        return await resolveWorktreeCheckoutKey({
          destination: repo,
          commonDir,
          commit,
          git: wrapped,
          gitOptions: {},
        });
      });

    const keyA1 = await resolveKey(repoA, commonA, commitA, () => configCallsA++);
    const keyB1 = await resolveKey(repoB, commonB, commitB, () => configCallsB++);
    const keyA2 = await resolveKey(repoA, commonA, commitA, () => configCallsA++);
    const keyB2 = await resolveKey(repoB, commonB, commitB, () => configCallsB++);

    expect(keyA1).toBeTruthy();
    expect(keyB1).toBeTruthy();
    expect(keyA1).not.toBe(keyB1);
    expect(keyA2).toBe(keyA1);
    expect(keyB2).toBe(keyB1);
    expect(configCallsA).toBe(1);
    expect(configCallsB).toBe(1);

    expect(await readCachedWorktreeAutoSetupMerge(commonA, false)).toBe("always");
    expect(await readCachedWorktreeAutoSetupMerge(commonB, false)).toBe("false");

    await git(repoA, "config", "core.autocrlf", "true");
    await git(repoA, "config", "branch.autoSetupMerge", "simple");

    expect(await readCachedWorktreeAutoSetupMerge(commonA, false)).toBeUndefined();
    const keyA3 = await resolveKey(repoA, commonA, commitA, () => configCallsA++);
    expect(keyA3).toBeTruthy();
    expect(keyA3).not.toBe(keyA1);
    expect(configCallsA).toBe(2);
    expect(configCallsB).toBe(1);
    expect(await readCachedWorktreeAutoSetupMerge(commonA, false)).toBe("simple");
  });

  it("shares the filter check for a commit but declines snapshots when a tracked file starts using it", async () => {
    const repo = await createRepo(tempDirs.make("openclaw-hot-path-filter-"));
    await git(repo, "config", "filter.lfs.required", "false");
    await fs.mkdir(path.join(repo, "assets"));
    await fs.writeFile(path.join(repo, "assets/.gitattributes"), "*.bin filter=lfs\n");
    await git(repo, "add", "assets");
    await git(repo, "commit", "-m", "track binary assets");
    const unused = await git(repo, "rev-parse", "HEAD");
    await fs.writeFile(path.join(repo, "assets/file.bin"), "content");
    await git(repo, "add", "assets");
    await git(repo, "commit", "-m", "add filtered file");
    const active = await git(repo, "rev-parse", "HEAD");
    const commands = vi.spyOn(commandRunner, "runCommandWithTimeout");
    await withWorktreeGitConfig(repo, false, {}, async (policy) => {
      const resolve = (commit: string) =>
        resolveWorktreeCheckoutKey({
          destination: repo,
          commonDir: path.join(repo, ".git"),
          commit,
          git: policy,
          gitOptions: {},
        });
      const [first, concurrent] = await Promise.all([resolve(unused), resolve(unused)]);
      expect(first).toBeTruthy();
      expect(concurrent).toBe(first);
      expect(await resolve(active)).toBeUndefined();
      expect(await resolve(unused)).toBe(first);
      expect(commands.mock.calls.filter(([argv]) => argv.includes("ls-files"))).toHaveLength(2);
    });
  });

  it("checks branch existence with O(1) show-ref without for-each-ref and memoizes lookups", async () => {
    const repo = await createRepo(tempDirs.make("openclaw-hot-path-inv-"));
    await git(repo, "branch", "openclaw/existing-branch");
    const calls: string[][] = [];
    const realRun = commandRunner.runCommandWithTimeout;
    vi.spyOn(commandRunner, "runCommandWithTimeout").mockImplementation(async (argv, options) => {
      calls.push([...argv]);
      return await realRun(argv, options);
    });

    const named = await readWorktreeGitInventory(repo, "existing-branch");
    expect(await named.hasBranch("refs/heads/openclaw/existing-branch")).toBe(true);
    expect(await named.hasBranch("refs/heads/openclaw/existing-branch")).toBe(true);
    expect(calls.some((argv) => argv.includes("for-each-ref"))).toBe(false);
    expect(calls.some((argv) => argv.includes("worktree"))).toBe(false);
    expect(calls.filter((argv) => argv.includes("show-ref"))).toHaveLength(1);

    calls.length = 0;
    const generated = await readWorktreeGitInventory(repo);
    expect(await generated.hasBranch("refs/heads/openclaw/missing-branch")).toBe(false);
    expect(await generated.hasBranch("refs/heads/openclaw/missing-branch")).toBe(false);
    expect(calls.some((argv) => argv.includes("for-each-ref"))).toBe(false);
    expect(calls.filter((argv) => argv.includes("show-ref"))).toHaveLength(1);
    expect(await fs.stat(path.join(repo, ".git"))).toBeTruthy();
  });

  it("bypasses checkout policy cache when include.path is configured and never returns cached autoSetupMerge for sourceOnly", async () => {
    const repo = await createRepo(tempDirs.make("openclaw-hot-path-include-"));
    const included = path.join(path.dirname(repo), "extra.gitconfig");
    await fs.writeFile(included, "[core]\n\tautocrlf = false\n");
    await git(repo, "config", "include.path", included);
    const commit = await git(repo, "rev-parse", "HEAD");
    const commonDir = path.join(repo, ".git");

    const resolveKey = async () =>
      await withWorktreeGitConfig(repo, false, {}, async (policyGit) =>
        resolveWorktreeCheckoutKey({
          destination: repo,
          commonDir,
          commit,
          git: policyGit,
          gitOptions: {},
        }),
      );

    const keyBefore = await resolveKey();
    await fs.writeFile(included, "[core]\n\tautocrlf = true\n");
    const keyAfter = await resolveKey();
    expect(keyBefore).toBeTruthy();
    expect(keyAfter).toBeTruthy();
    expect(keyAfter).not.toBe(keyBefore);
    expect(await readCachedWorktreeAutoSetupMerge(commonDir, true)).toBeUndefined();
  });
});
