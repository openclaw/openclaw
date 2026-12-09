import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { requireGit } from "../../agents/worktrees/git.js";
import { verifyReconciledWorkspaceFinal } from "./workspace-finalize.js";
import { prepareLocalWorkspaceReconciliation } from "./workspace-local-reconciliation.js";
import { emptyJournal, workspaceJournal } from "./workspace-manifest-fixtures.test-support.js";
import { captureWorkspaceManifest } from "./workspace-manifest-worker.js";
import {
  parseWorkerWorkspaceManifest,
  serializeWorkerWorkspaceManifest,
} from "./workspace-manifest.js";
import { expectWorkspaceFiles } from "./workspace-recovery.test-support.js";
import {
  adoptStagedWorkerWorkspaceHistory,
  applyStagedWorkerWorkspaceResult,
  hasWorkerWorkspaceResultRef,
  preparedWorkerWorkspaceResultRef,
  workerWorkspaceResultRef,
} from "./workspace-result-staging.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const inactiveQuiescence = { assertActive: async () => {}, resume: async () => {} };
type Request = Parameters<typeof prepareLocalWorkspaceReconciliation>[0]["request"];
type RequestOptions = Omit<Request, "localPath" | "remoteWorkspaceDir" | "baseManifestRef">;
function prepare(root: string, baseManifestRef: string, options: RequestOptions) {
  return prepareLocalWorkspaceReconciliation({
    request: {
      localPath: root,
      remoteWorkspaceDir: "/worker/workspace",
      baseManifestRef,
      ...options,
    },
    hashMemo: new Map(),
  });
}
type CapturedManifest = Awaited<ReturnType<typeof captureWorkspaceManifest>>;
function manifestPair(base: CapturedManifest, current = base) {
  return {
    current: current.manifest,
    baseRaw: serializeWorkerWorkspaceManifest(base.manifest),
    currentRaw: serializeWorkerWorkspaceManifest(current.manifest),
    currentManifestRef: current.manifestRef,
  };
}
async function commitFixture(root: string) {
  await requireGit(root, ["add", "."]);
  await requireGit(root, [
    "-c",
    "user.name=Workspace Fixture",
    "-c",
    "user.email=workspace@example.invalid",
    "commit",
    "--quiet",
    "--no-gpg-sign",
    "-m",
    "base",
  ]);
  return await requireGit(root, ["rev-parse", "HEAD"]);
}
async function prepareUnchangedWorkspace(options?: {
  applied?: boolean;
  localContent?: string;
  assertCurrent?: () => void;
  beforeRemoteFence?: () => Promise<void>;
  onRenew?: (root: string) => Promise<void>;
}) {
  const root = tempDirs.make("openclaw-unchanged-reconciliation-");
  const stagingRoot = tempDirs.make("openclaw-unchanged-reconciliation-staging-");
  await fs.writeFile(path.join(root, "result.txt"), "base\n");
  const base = await captureWorkspaceManifest({ root, baseCommit: null });
  if (options?.localContent) {
    await fs.writeFile(path.join(root, "result.txt"), options.localContent);
  }
  const ref = workerWorkspaceResultRef("unchanged-result");
  const journal = {
    load: async () =>
      options?.applied
        ? {
            ...workspaceJournal(base.manifestRef, base.manifestRef),
            appliedManifestRef: base.manifestRef,
          }
        : undefined,
    begin: vi.fn(async () => {}),
    commit: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
  };
  const record = vi.fn();
  const publishAcceptedManifest = vi.fn();
  const verifyStable = vi.fn(async () => options?.beforeRemoteFence?.());
  const reconcile = await prepare(root, base.manifestRef, {
    journal,
    stagedResult: { ref, record },
    assertCurrent: options?.assertCurrent,
  });
  const reconciliation = await reconcile({
    ...manifestPair(base),
    stagingRoot,
    manifestRef: () => base.manifestRef,
    publishAcceptedManifest,
    verifyStable,
  });
  const quiescence = {
    assertActive: vi.fn(async () => options?.onRenew?.(root)),
    resume: vi.fn(async () => {}),
  };
  return {
    root,
    base,
    ref,
    journal,
    record,
    publishAcceptedManifest,
    verifyStable,
    reconciliation,
    quiescence,
  };
}

describe("unchanged local workspace reconciliation", () => {
  it("finishes an applied result without undoing the files or accepting a changed worktree", async () => {
    const f = await prepareUnchangedWorkspace({ applied: true });
    await verifyReconciledWorkspaceFinal(f.reconciliation, f.quiescence);
    expect(f.journal.commit).toHaveBeenCalledWith(f.base.manifestRef);
    expect(f.journal.abort).not.toHaveBeenCalled();
    await expect(
      prepareUnchangedWorkspace({ applied: true, localContent: "later edit" }),
    ).rejects.toThrow("awaits fence acceptance");
  });

  it("retains unavailable Git history when file bytes were already reconciled", async () => {
    const root = tempDirs.make("openclaw-unavailable-history-");
    await requireGit(root, ["init", "--quiet"]);
    await fs.writeFile(path.join(root, "result.txt"), "kept file\n");
    const baseCommit = await commitFixture(root);
    const base = await captureWorkspaceManifest({ root, baseCommit });
    const ref = workerWorkspaceResultRef("unavailable-history");
    const record = vi.fn();
    const reconcile = await prepare(root, base.manifestRef, {
      journal: emptyJournal(),
      stagedResult: { ref, record },
    });
    const reconciliation = await reconcile({
      ...manifestPair(base),
      stagingRoot: root,
      manifestRef: () => base.manifestRef,
      publishAcceptedManifest: async () => {},
      verifyStable: async () => {},
      gitHistory: {
        baseCommit,
        headCommit: baseCommit,
        descendsFromBase: false,
        unavailableReason: "worker Git repository is not a standalone checkout",
      },
    });
    await verifyReconciledWorkspaceFinal(reconciliation, inactiveQuiescence);
    expect(record).toHaveBeenCalledExactlyOnceWith(ref);
    await expect(adoptStagedWorkerWorkspaceHistory({ root, stagedResultRef: ref })).resolves.toBe(
      "Cloud worker commits were not adopted: worker Git repository is not a standalone checkout. File changes were reconciled and kept for review.",
    );
    expect(await requireGit(root, ["rev-parse", "HEAD"])).toBe(baseCommit);
    await expect(fs.readFile(path.join(root, "result.txt"), "utf8")).resolves.toBe("kept file\n");
  });

  it("retains published host additions across accepted replay and a later worker deletion", async () => {
    const root = tempDirs.make("openclaw-accepted-host-recovery-");
    const worker = tempDirs.make("openclaw-accepted-host-worker-");
    const manifests = new Map<string, string>();
    await requireGit(root, ["init", "--quiet"]);
    await fs.writeFile(path.join(root, "base.txt"), "base\n");
    await fs.writeFile(path.join(worker, "base.txt"), "base\n");
    const baseCommit = await commitFixture(root);
    const base = await captureWorkspaceManifest({ root, baseCommit });
    manifests.set(base.manifestRef, serializeWorkerWorkspaceManifest(base.manifest));
    let committedRef = base.manifestRef;
    let remoteRef = base.manifestRef;
    const journal = {
      ...emptyJournal(),
      commit: async (ref: string) => {
        expect(remoteRef).toBe(ref);
        committedRef = ref;
      },
    };
    const ref = workerWorkspaceResultRef("accepted-host-recovery");
    const reconcile = async (baseline: typeof base, current: typeof base, stagedRef: string) => {
      const reconcileSnapshot = await prepare(root, baseline.manifestRef, {
        journal,
        stagedResult: { ref: stagedRef, record: () => {} },
      });
      const reconciliation = await reconcileSnapshot({
        ...manifestPair(baseline, current),
        stagingRoot: worker,
        manifestRef: () => remoteRef,
        publishAcceptedManifest: async (accepted) => {
          // Synthetic transport copies real accepted fixture bytes to the worker.
          for (const entry of accepted.manifest.entries) {
            if (entry.type !== "file") {
              throw new Error("Diagnostic fixture expects regular files");
            }
            await fs.copyFile(path.join(root, entry.path), path.join(worker, entry.path));
          }
          const observed = await captureWorkspaceManifest({ root: worker, baseCommit });
          expect(observed.manifestRef).toBe(accepted.manifestRef);
          manifests.set(accepted.manifestRef, serializeWorkerWorkspaceManifest(accepted.manifest));
          remoteRef = accepted.manifestRef;
        },
        verifyStable: async () => {
          const observed = await captureWorkspaceManifest({ root: worker, baseCommit });
          expect(observed.manifestRef).toBe(remoteRef);
        },
      });
      return await verifyReconciledWorkspaceFinal(reconciliation, inactiveQuiescence);
    };
    await fs.writeFile(path.join(root, "published.txt"), "published host bytes\n");
    await requireGit(root, ["add", "--", "published.txt"]);
    const accepted = await reconcile(base, base, ref);
    expect(accepted?.manifest.entries.map((entry) => entry.path)).toEqual([
      "base.txt",
      "published.txt",
    ]);
    expect(committedRef).toBe(remoteRef);
    await expect(fs.readFile(path.join(worker, "published.txt"), "utf8")).resolves.toBe(
      "published host bytes\n",
    );
    await fs.writeFile(path.join(root, "unpublished.txt"), "later host bytes\n");
    await requireGit(root, ["add", "--", "unpublished.txt"]);
    // Match the already-accepted pending-result production call, without admitting a new index.
    const replay = await applyStagedWorkerWorkspaceResult({
      root,
      stagedResultRef: ref,
      expectedBaseManifestRef: committedRef,
      alreadyAccepted: true,
      journal,
      assertCurrent: () => {},
    });
    await replay.verifyLocalStable();
    expect(committedRef).toBe(accepted?.manifestRef);
    expect(replay.manifest.entries.some((entry) => entry.path === "unpublished.txt")).toBe(false);
    await fs.rm(path.join(worker, "published.txt"));
    const deleted = await captureWorkspaceManifest({ root: worker, baseCommit });
    remoteRef = deleted.manifestRef;
    // The next worker result resolves the placement's durable digest, not the
    // recovery helper's diagnostic snapshot, from its retained manifest registry.
    const nextBase = {
      manifestRef: committedRef,
      manifest: parseWorkerWorkspaceManifest(manifests.get(committedRef)!, committedRef),
    };
    await reconcile(nextBase, deleted, workerWorkspaceResultRef("accepted-host-delete"));
    for (const directory of [root, worker]) {
      await expect(fs.access(path.join(directory, "published.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
  });

  it.each([false, true])(
    "publishes host-staged additions with worker changes=%s without enrolling other host files",
    async (workerChanged) => {
      const root = tempDirs.make("openclaw-staged-host-reconciliation-");
      const stagingRoot = tempDirs.make("openclaw-staged-host-reconciliation-payload-");
      await requireGit(root, ["init", "--quiet"]);
      await fs.writeFile(path.join(root, "base.txt"), "base\n");
      await fs.writeFile(path.join(root, ".gitignore"), "private.txt\n");
      const baseCommit = await commitFixture(root);
      const base = await captureWorkspaceManifest({ root, baseCommit });
      await fs.mkdir(path.join(root, "added"));
      await fs.writeFile(path.join(root, "added", "gateway.txt"), "gateway content\n");
      await fs.writeFile(path.join(root, "untracked.txt"), "unadmitted host bytes\n");
      await fs.writeFile(path.join(root, "private.txt"), "ignored host bytes\n");
      await requireGit(root, ["add", "--", "added/gateway.txt"]);
      let current = base;
      if (workerChanged) {
        await fs.copyFile(path.join(root, "base.txt"), path.join(stagingRoot, "base.txt"));
        await fs.copyFile(path.join(root, ".gitignore"), path.join(stagingRoot, ".gitignore"));
        await fs.writeFile(path.join(stagingRoot, "node.txt"), "node content\n");
        current = await captureWorkspaceManifest({ root: stagingRoot, baseCommit });
      }
      const publishAcceptedManifest = vi.fn();
      const reconcileSnapshot = await prepare(root, base.manifestRef, {
        journal: emptyJournal(),
        stagedResult: { ref: workerWorkspaceResultRef("host-staged-result"), record: () => {} },
      });
      const reconciliation = await reconcileSnapshot({
        ...manifestPair(base, current),
        stagingRoot,
        manifestRef: () => current.manifestRef,
        publishAcceptedManifest,
        verifyStable: async () => {},
      });
      const applied = await verifyReconciledWorkspaceFinal(reconciliation, inactiveQuiescence);
      expect(applied?.manifest.entries.map((entry) => entry.path)).toEqual([
        ".gitignore",
        "added/gateway.txt",
        "base.txt",
        ...(workerChanged ? ["node.txt"] : []),
      ]);
      expect(publishAcceptedManifest).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ manifestRef: applied?.manifestRef, manifest: applied?.manifest }),
      );
      expect(applied?.conflictPaths).toEqual([]);
      await expectWorkspaceFiles(root, {
        "untracked.txt": "unadmitted host bytes\n",
        "private.txt": "ignored host bytes\n",
      });
    },
  );

  it("admits worker-created paths without enrolling preexisting Gateway-only paths", async () => {
    const root = tempDirs.make("openclaw-private-host-reconciliation-");
    const stagingRoot = tempDirs.make("openclaw-private-host-reconciliation-payload-");
    await requireGit(root, ["init", "--quiet"]);
    await fs.writeFile(path.join(root, "base.txt"), "base\n");
    await fs.writeFile(path.join(root, ".gitignore"), "*.env\nprivate-file\nprivate/\nlink\n");
    const baseCommit = await commitFixture(root);
    const base = await captureWorkspaceManifest({ root, baseCommit });
    await fs.cp(root, stagingRoot, {
      recursive: true,
      filter: (source) => path.basename(source) !== ".git",
    });
    for (const [name, content] of Object.entries({
      "private.env": "Gateway secret\n",
      "same.env": "known value\n",
      "staged.env": "explicit Gateway input\n",
      "private-file": "Gateway private file\n",
    })) {
      await fs.writeFile(path.join(root, name), content);
    }
    await fs.mkdir(path.join(root, "private"));
    await fs.writeFile(path.join(root, "private", "secret.txt"), "nested Gateway secret\n");
    await fs.symlink("private", path.join(root, "link"));
    await fs.mkdir(path.join(root, "ordinary"));
    await fs.writeFile(path.join(root, "ordinary", "local.txt"), "unselected local file\n");
    await requireGit(root, ["add", "--force", "--", "staged.env"]);
    for (const [name, content] of Object.entries({
      "private.env": "worker replacement\n",
      "same.env": "known value\n",
      "staged.env": "worker replacement\n",
      "private-file/child.txt": "worker replacement\n",
      "link/secret.txt": "worker replacement\n",
      "ordinary/new.txt": "new worker output\n",
    })) {
      await fs.mkdir(path.dirname(path.join(stagingRoot, name)), { recursive: true });
      await fs.writeFile(path.join(stagingRoot, name), content);
    }
    const current = await captureWorkspaceManifest({ root: stagingRoot, baseCommit });
    const publishAcceptedManifest = vi.fn();
    const reconcile = await prepare(root, base.manifestRef, {
      journal: emptyJournal(),
      stagedResult: { ref: workerWorkspaceResultRef("private-host-result"), record: () => {} },
    });
    const reconciliation = await reconcile({
      ...manifestPair(base, current),
      stagingRoot,
      manifestRef: () => current.manifestRef,
      publishAcceptedManifest,
      verifyStable: async () => {},
    });
    const applied = await verifyReconciledWorkspaceFinal(reconciliation, inactiveQuiescence);

    expect(applied?.manifest.entries.map((entry) => entry.path)).toEqual([
      ".gitignore",
      "base.txt",
      "ordinary/new.txt",
      "staged.env",
    ]);
    expect(applied?.manifest.directories).toEqual(["ordinary"]);
    expect(publishAcceptedManifest).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ manifestRef: applied?.manifestRef, manifest: applied?.manifest }),
    );
    await expectWorkspaceFiles(root, {
      "private.env": "Gateway secret\n",
      "same.env": "known value\n",
      "staged.env": "explicit Gateway input\n",
      "private-file": "Gateway private file\n",
      "private/secret.txt": "nested Gateway secret\n",
      "ordinary/local.txt": "unselected local file\n",
      "ordinary/new.txt": "new worker output\n",
    });
  });

  it.each([undefined, "local change\n"])(
    "retains a result ref only when local content %j needs reconciliation",
    async (localContent) => {
      const f = await prepareUnchangedWorkspace({ localContent });
      const { root, base, ref, reconciliation, quiescence, journal } = f;
      const hasRef = (stagedResultRef: string) =>
        hasWorkerWorkspaceResultRef({ root, stagedResultRef });
      const prepared = preparedWorkerWorkspaceResultRef(ref);
      if (localContent) {
        expect(reconciliation.changed).toBe(false);
        expect(reconciliation.acceptUnchangedStagedResult).toBeUndefined();
      } else {
        expect(reconciliation.acceptUnchangedStagedResult).toBeTypeOf("function");
        expect(f.verifyStable).not.toHaveBeenCalled();
        expect(journal.commit).not.toHaveBeenCalled();
        await expect(hasRef(prepared)).resolves.toBe(false);
        expect(f.record).not.toHaveBeenCalled();
      }
      const applied = await verifyReconciledWorkspaceFinal(reconciliation, quiescence);
      expect(f.verifyStable).toHaveBeenCalledTimes(localContent ? 3 : 1);
      expect(quiescence.assertActive).toHaveBeenCalledTimes(localContent ? 2 : 1);
      expect(f.publishAcceptedManifest).toHaveBeenCalledTimes(localContent ? 1 : 0);
      expect(journal.commit).toHaveBeenCalledExactlyOnceWith(applied?.manifestRef);
      if (localContent) {
        expect(f.record).toHaveBeenCalledExactlyOnceWith(ref);
        await expect(hasRef(ref)).resolves.toBe(true);
        expect(applied?.manifestRef).not.toBe(base.manifestRef);
        await expect(fs.readFile(path.join(root, "result.txt"), "utf8")).resolves.toBe(
          localContent,
        );
      } else {
        expect(applied).toMatchObject({ manifestRef: base.manifestRef, conflictPaths: [] });
        expect(journal.begin).not.toHaveBeenCalled();
        expect(f.record).not.toHaveBeenCalled();
        await expect(hasRef(ref)).resolves.toBe(false);
        await expect(hasRef(prepared)).resolves.toBe(false);
        expect(await fs.readdir(root)).toEqual(["result.txt"]);
      }
    },
  );

  it.each(["local", "owner"] as const)(
    "rejects a late %s change after renewal without accepting the result",
    async (side) => {
      let current = true;
      const f = await prepareUnchangedWorkspace({
        assertCurrent: () => {
          if (!current) {
            throw new Error("stale result owner");
          }
        },
        onRenew: async (root) => {
          if (side === "local") {
            await fs.writeFile(path.join(root, "result.txt"), "late local write\n");
          }
        },
        beforeRemoteFence: async () => {
          if (side === "owner") {
            current = false;
          }
        },
      });
      const final = verifyReconciledWorkspaceFinal(f.reconciliation, f.quiescence);
      if (side === "owner") {
        await expect(final).rejects.toThrow("stale result owner");
      } else {
        await expect(final).rejects.toMatchObject({ reclaimDisposition: "retry" });
      }
      expect(f.journal.commit).not.toHaveBeenCalled();
      expect(f.record).not.toHaveBeenCalled();
      if (side !== "owner") {
        for (const stagedResultRef of [f.ref, preparedWorkerWorkspaceResultRef(f.ref)]) {
          await expect(
            hasWorkerWorkspaceResultRef({ root: f.root, stagedResultRef }),
          ).resolves.toBe(false);
        }
      }
    },
  );
});
