import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { requireGit } from "../../agents/worktrees/git.js";
import { updateRegistryWorktree } from "../../agents/worktrees/registry.js";
import { ManagedWorktreeService, SNAPSHOT_RETENTION_MS } from "../../agents/worktrees/service.js";
import * as processExec from "../../process/exec.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../../state/openclaw-state-db.js";
import {
  cleanupWorkerWorkspaceResultRef,
  deleteStagedWorkerWorkspaceResult,
  deleteWorkerWorkspaceResultCleanupRefs,
  hasWorkerWorkspaceResultRef,
  moveStagedWorkerWorkspaceResultToCleanup,
  preparedWorkerWorkspaceResultRef,
  restoreStagedWorkerWorkspaceResultFromCleanup,
  workerWorkspaceResultRef,
} from "./workspace-result-staging.js";

const tempDirs = createTempDirTracker();

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeOpenClawStateDatabaseForTest();
  tempDirs.cleanup();
});

async function repository() {
  const root = await fs.realpath(tempDirs.make("openclaw-workspace-ref-"));
  await requireGit(root, ["init", "--quiet", "-b", "main"]);
  await requireGit(root, [
    "-c",
    "user.name=OpenClaw Test",
    "-c",
    "user.email=test@localhost",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "--allow-empty",
    "-m",
    "seed",
  ]);
  return root;
}

it("shares ref serialization and deferred retention between snapshots and result recovery", async () => {
  let resultDiscoveries = 0;
  vi.stubEnv("GIT_COMMON_DIR", undefined);
  const root = await repository();
  const other = await repository();
  const hasRef = (stagedResultRef: string, repositoryRoot = root) =>
    hasWorkerWorkspaceResultRef({ root: repositoryRoot, stagedResultRef });
  const refStates = (...refs: string[]) => Promise.all(refs.map((ref) => hasRef(ref)));
  const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
  const service = new ManagedWorktreeService({
    env,
    getConfig: () => ({}),
  });
  const worktree = await service.create({ repoRoot: root, name: "snapshot", baseRef: "HEAD" });
  const removed = await service.remove({ id: worktree.id, reason: "test" });
  // This fixture owns the only checkout in its isolated state directory.
  await expect
    .poll(
      async () => {
        const siblings = await fs.readdir(path.dirname(worktree.path));
        return siblings.filter((name) => name.startsWith(".openclaw-removing-"));
      },
      { timeout: 65_000 },
    )
    .toEqual([]);
  const snapshotRef = expectDefined(removed.snapshotRef, "removed worktree snapshot");
  const snapshotHead = await requireGit(root, ["rev-parse", `${snapshotRef}^{commit}`]);
  const linked = path.join(root, "linked");
  await requireGit(root, ["worktree", "add", "--detach", linked, "HEAD"]);
  const stagedResultRef = workerWorkspaceResultRef("queued-result");
  const candidateRef = preparedWorkerWorkspaceResultRef(stagedResultRef);
  for (const repositoryRoot of [root, other]) {
    await requireGit(repositoryRoot, ["update-ref", stagedResultRef, "HEAD"]);
    await requireGit(repositoryRoot, ["update-ref", candidateRef, "HEAD"]);
  }
  const retainedRef = cleanupWorkerWorkspaceResultRef(workerWorkspaceResultRef("retained"));
  await requireGit(root, ["update-ref", retainedRef, "HEAD"]);
  const retainedRefs = new Set<string>();
  const readRetainedRefs = vi.fn(() => retainedRefs);
  await updateRegistryWorktree(env, worktree.id, {
    removedAt: Date.now() - SNAPSHOT_RETENTION_MS - 1,
  });

  const started = createDeferred();
  const release = createDeferred();
  const discovered = createDeferred();
  let mutations = 0;
  const run = processExec.runCommandWithTimeout;
  vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv, options) => {
    const args = argv.slice(argv.indexOf("-C") + 2);
    const commandRoot = argv[argv.indexOf("-C") + 1];
    if (args[0] === "update-ref" && commandRoot !== other) {
      mutations += 1;
      if (
        typeof options !== "number" &&
        options?.input?.toString().includes(`delete ${snapshotRef}\0`)
      ) {
        started.resolve();
        await release.promise;
      }
    }
    const result = await run(argv, options);
    if (
      commandRoot === linked &&
      args[0] === "rev-parse" &&
      args[1] === "--git-common-dir" &&
      ++resultDiscoveries === 2
    ) {
      discovered.resolve();
    }
    return result;
  });
  const pruning = service.gc();
  let move: Promise<string> | undefined;
  let cleanup: Promise<void> | undefined;
  try {
    await awaitGateBeforeSettlement(
      started.promise,
      pruning,
      "Snapshot expiry settled before reaching the shared ref queue gate",
    );
    move = moveStagedWorkerWorkspaceResultToCleanup({ root: linked, stagedResultRef });
    cleanup = deleteWorkerWorkspaceResultCleanupRefs({
      root: linked,
      retainedRefs: readRetainedRefs,
    });
    void Promise.allSettled([move, cleanup]);
    // Both writers must capture their environment before the redirect below.
    await discovered.promise;
    // An independent full ref operation must progress while this repository's
    // writer is parked; a quick read alone can outrun the queued caller's discovery.
    await moveStagedWorkerWorkspaceResultToCleanup({ root: other, stagedResultRef });
    await expect(hasRef(stagedResultRef, linked)).resolves.toBe(true);
    expect(mutations).toBe(1);
    expect(await requireGit(root, ["rev-parse", `${snapshotRef}^{commit}`])).toBe(snapshotHead);
    expect(readRetainedRefs).not.toHaveBeenCalled();
    // A queued result writer must not adopt a later repository redirect.
    vi.stubEnv("GIT_COMMON_DIR", path.join(other, ".git"));
  } finally {
    retainedRefs.add(retainedRef);
    release.resolve();
    await Promise.allSettled([pruning, ...(move ? [move] : []), ...(cleanup ? [cleanup] : [])]);
    vi.stubEnv("GIT_COMMON_DIR", undefined);
  }
  await cleanup;
  expect(readRetainedRefs).toHaveBeenCalledOnce();
  await expect(hasRef(retainedRef)).resolves.toBe(true);
  expect((await pruning).snapshotsPruned).toBe(1);
  const cleanupRef = await expectDefined(move, "queued worker result move");
  expect(await refStates(stagedResultRef, candidateRef, cleanupRef)).toEqual([false, false, true]);

  await restoreStagedWorkerWorkspaceResultFromCleanup({
    root: linked,
    cleanupRef,
    stagedResultRef,
  });
  expect(await refStates(stagedResultRef, cleanupRef)).toEqual([true, false]);
  await moveStagedWorkerWorkspaceResultToCleanup({ root: linked, stagedResultRef });
  await deleteWorkerWorkspaceResultCleanupRefs({ root: linked });
  expect(await requireGit(root, ["for-each-ref", "--format=%(refname)", "refs/openclaw/"])).toBe(
    "",
  );
});

it.each([false, true])(
  "preserves native external packed-ref contention without retrying or deleting its lock (bare=%s)",
  async (bare) => {
    let root = await repository();
    if (bare) {
      const bareRoot = path.join(tempDirs.make("openclaw-workspace-bare-ref-"), "repo.git");
      await requireGit(root, ["clone", "--bare", "--no-hardlinks", "--", root, bareRoot]);
      root = await fs.realpath(bareRoot);
    }
    const stagedResultRef = workerWorkspaceResultRef("external-lock");
    await requireGit(root, ["update-ref", stagedResultRef, "HEAD"]);
    const lock = path.join(root, bare ? "." : ".git", "packed-refs.lock");
    await fs.writeFile(lock, "external owner\n", { flag: "wx" });
    const commandSpy = vi.spyOn(processExec, "runCommandWithTimeout");
    try {
      await expect(deleteStagedWorkerWorkspaceResult({ root, stagedResultRef })).rejects.toThrow(
        "packed-refs.lock",
      );
      await expect(fs.readFile(lock, "utf8")).resolves.toBe("external owner\n");
      await expect(hasWorkerWorkspaceResultRef({ root, stagedResultRef })).resolves.toBe(true);
      const deleteAttempts = commandSpy.mock.calls.filter(([argv]) =>
        argv.includes("update-ref"),
      ).length;
      expect(deleteAttempts).toBe(1);
    } finally {
      await fs.rm(lock, { force: true });
    }
    await deleteStagedWorkerWorkspaceResult({ root, stagedResultRef });
    await expect(hasWorkerWorkspaceResultRef({ root, stagedResultRef })).resolves.toBe(false);
  },
);
