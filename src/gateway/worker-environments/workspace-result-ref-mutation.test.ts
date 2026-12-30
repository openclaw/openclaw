import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import { requireGit } from "../../agents/worktrees/git.js";
import { updateRegistryWorktree } from "../../agents/worktrees/registry.js";
import { ManagedWorktreeService, SNAPSHOT_RETENTION_MS } from "../../agents/worktrees/service.js";
import { waitForRetiredCheckoutCleanup } from "../../agents/worktrees/service.test-support.js";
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
  markWorkerWorkspaceResultReplaced,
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
  await waitForRetiredCheckoutCleanup(worktree);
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

  const startedGate = createEnteredGate();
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
        await startedGate.hold();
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
    await startedGate.waitForEntry(
      pruning,
      "Snapshot expiry settled before reaching the shared ref queue gate",
    );
    move = moveStagedWorkerWorkspaceResultToCleanup({ root: linked, stagedResultRef });
    cleanup = deleteWorkerWorkspaceResultCleanupRefs({
      root: linked,
      retainedRefs: readRetainedRefs,
    });
    void Promise.allSettled([move, cleanup]);
    await discovered.promise;
    await moveStagedWorkerWorkspaceResultToCleanup({ root: other, stagedResultRef });
    await expect(hasRef(stagedResultRef, linked)).resolves.toBe(true);
    expect(mutations).toBe(1);
    expect(await requireGit(root, ["rev-parse", `${snapshotRef}^{commit}`])).toBe(snapshotHead);
    expect(readRetainedRefs).not.toHaveBeenCalled();
    vi.stubEnv("GIT_COMMON_DIR", path.join(other, ".git"));
  } finally {
    retainedRefs.add(retainedRef);
    startedGate.release();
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

it("expires only replaced conflict versions during worktree cleanup", async () => {
  const root = await repository();
  const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") };
  const service = new ManagedWorktreeService({ env, getConfig: () => ({}) });
  const worktree = await service.create({ repoRoot: root, name: "chat", baseRef: "HEAD" });
  const tree = await requireGit(root, ["rev-parse", "HEAD^{tree}"]);
  const date = "1970-01-01T00:00:00Z";
  const result = await requireGit(root, ["commit-tree", tree, "-m", "result"], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "OpenClaw",
      GIT_AUTHOR_EMAIL: "openclaw@localhost",
      GIT_COMMITTER_NAME: "OpenClaw",
      GIT_COMMITTER_EMAIL: "openclaw@localhost",
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
  });
  const expired = workerWorkspaceResultRef("replaced-long-ago");
  const recent = workerWorkspaceResultRef("replaced-recently");
  const live = workerWorkspaceResultRef("live-conflict");
  const unfinished = workerWorkspaceResultRef("unfinished-save");
  const kept = [
    recent,
    live,
    unfinished,
    preparedWorkerWorkspaceResultRef(unfinished),
    cleanupWorkerWorkspaceResultRef(unfinished),
  ];
  for (const ref of [expired, ...kept]) {
    await requireGit(root, ["update-ref", ref, result]);
  }
  const now = Date.now();
  const clock = vi.spyOn(Date, "now");
  clock.mockReturnValue(now - SNAPSHOT_RETENTION_MS - 60_000);
  await markWorkerWorkspaceResultReplaced({ root: worktree.path, stagedResultRef: expired });
  clock.mockReturnValue(now - SNAPSHOT_RETENTION_MS + 60_000);
  await markWorkerWorkspaceResultReplaced({ root: worktree.path, stagedResultRef: recent });
  clock.mockRestore();

  await service.gc();

  const remaining = await requireGit(root, [
    "for-each-ref",
    "--format=%(refname)",
    "refs/openclaw/",
  ]);
  expect(remaining.split("\n").filter((ref) => !ref.includes("/worker-result-replaced/"))).toEqual(
    kept.toSorted(),
  );
  expect(remaining).toContain("/replaced-recently");
  expect(remaining).not.toContain("replaced-long-ago");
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
