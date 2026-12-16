import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, vi } from "vitest";
import { getRegistryWorktree } from "../../agents/worktrees/registry.test-support.js";
import type { ManagedWorktreeService } from "../../agents/worktrees/service.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { withLocalWorkspaceProjection } from "./local-workspace-projection.js";
import { withLocalWorkspaceStore } from "./local-workspace-store.js";
import { readLocalWorkspaceProjection } from "./local-workspace-store.test-support.js";
import type { LocalWorkspaceOwner } from "./local-workspace-types.js";

const prepare = (owner: LocalWorkspaceOwner) =>
  withLocalWorkspaceProjection(owner, (state) => state.prepare());
const synchronize = (owner: LocalWorkspaceOwner) =>
  withLocalWorkspaceProjection(owner, (state) => state.synchronize("canonical"));
const writeText = (directory: string, relative: string, data: string) =>
  fs.writeFile(path.join(directory, relative), data);
async function expectText(directory: string, relative: string, expected: string) {
  expect(await fs.readFile(path.join(directory, relative), "utf8")).toBe(expected);
}
async function expectMissing(directory: string, ...parts: string[]) {
  await expect(fs.stat(path.join(directory, ...parts))).rejects.toMatchObject({ code: "ENOENT" });
}

export async function proveLastFileDirectoryRetention(owner: LocalWorkspaceOwner) {
  const canonical = owner.worktree.path;
  const projection = await prepare(owner);
  await fs.mkdir(path.join(projection, "retained/nested"), { recursive: true });
  await writeText(projection, "retained/nested/old.txt", "old content\n");
  await synchronize(owner);

  await fs.unlink(path.join(projection, "retained/nested/old.txt"));
  await synchronize(owner);
  expect((await fs.stat(path.join(canonical, "retained/nested"))).isDirectory()).toBe(true);
  await expectMissing(canonical, "retained/nested/old.txt");

  await writeText(projection, "retained/nested/new.txt", "new content\n");
  await synchronize(owner);
  await prepare(owner);
  await expectText(canonical, "retained/nested/new.txt", "new content\n");
  await expectText(projection, "retained/nested/new.txt", "new content\n");
  expect((await readLocalWorkspaceProjection(owner.worktree.id))?.pending_ref).toBeNull();
}

export async function proveAcceptedDirectoryRetention(
  owner: LocalWorkspaceOwner,
  service: ManagedWorktreeService,
  mode: "archive" | "interrupted eviction",
) {
  const canonical = owner.worktree.path;
  const repo = owner.worktree.repoRoot;
  const projection = await prepare(owner);
  const retained = ["accepted-ds", "accepted-py", "accepted-host", "still-empty"];
  for (const directory of [...retained, "authored", "explicit-delete"]) {
    await fs.mkdir(path.join(projection, directory));
  }
  await writeText(projection, "authored/.env.local", "authored ignored bytes\n");
  await synchronize(owner);
  for (const directory of retained) {
    expect((await fs.stat(path.join(canonical, directory))).isDirectory()).toBe(true);
  }

  await writeText(projection, "accepted-ds/.DS_Store", "derived metadata");
  for (const directory of ["accepted-py", "authored", "never-accepted-cache"]) {
    await fs.mkdir(path.join(projection, directory, "__pycache__"), { recursive: true });
    await writeText(projection, `${directory}/__pycache__/module.pyc`, "derived bytecode");
  }
  await fs.rmdir(path.join(projection, "explicit-delete"));
  await synchronize(owner);
  await writeText(canonical, "accepted-host/.DS_Store", "host metadata");
  await prepare(owner);
  for (const directory of retained) {
    expect((await fs.stat(path.join(canonical, directory))).isDirectory()).toBe(true);
  }
  await expectMissing(canonical, "never-accepted-cache");
  await expectMissing(canonical, "explicit-delete");
  await expectMissing(canonical, "accepted-ds/.DS_Store");
  await expectMissing(projection, "accepted-host/.DS_Store");

  let source = "original\n";
  if (mode === "interrupted eviction") {
    const { withWorktreeMutationLease } = await import("../../agents/worktrees/allocation.js");
    const { evictManagedWorktree } = await import("../../agents/worktrees/eviction.js");
    const { hasWorkerWorkspaceResultRef, workerWorkspaceResultStaging } =
      await import("./workspace-result-staging.js");
    const staging = vi
      .spyOn(workerWorkspaceResultStaging, "stageWorkerWorkspaceResult")
      .mockRejectedValueOnce(new Error("archive staging interrupted"));
    try {
      await expect(
        withWorktreeMutationLease({ env: process.env, id: owner.worktree.id }, (guard) =>
          evictManagedWorktree({
            env: process.env,
            record: owner.worktree,
            guard,
            reason: "idle-age",
            getConfig: () => ({}),
          }),
        ),
      ).rejects.toThrow("archive staging interrupted");
    } finally {
      staging.mockRestore();
    }
    const pending = (await readLocalWorkspaceProjection(owner.worktree.id))!;
    expect(pending.pending_ref).toBeTruthy();
    expect(
      await hasWorkerWorkspaceResultRef({ root: repo, stagedResultRef: pending.pending_ref! }),
    ).toBe(false);
    source = "newer projection bytes after interrupted staging\n";
    await writeText(projection, "source.txt", source);
    expect(getRegistryWorktree(process.env, owner.worktree.id)?.removedAt).toBeUndefined();
    await expectText(canonical, "authored/.env.local", "authored ignored bytes\n");
  }
  const removed = await service.remove({
    id: owner.worktree.id,
    reason: "directory-retention",
  });
  expect(removed.removed).toBe(true);
  await expectMissing(canonical);
  await closeOpenClawStateDatabaseAsync();
  await service.restore({ id: owner.worktree.id });
  await prepare(owner);
  for (const workspace of [canonical, projection]) {
    for (const directory of retained) {
      expect((await fs.stat(path.join(workspace, directory))).isDirectory()).toBe(true);
    }
    await expectText(workspace, "authored/.env.local", "authored ignored bytes\n");
    await expectText(workspace, "source.txt", source);
    await expectMissing(workspace, "explicit-delete");
  }
  await expectMissing(canonical, "never-accepted-cache");
  expect((await readLocalWorkspaceProjection(owner.worktree.id))?.pending_ref).toBeNull();
}

export async function prepareLegacyArchiveRetention(params: {
  owner: LocalWorkspaceOwner;
  receipt: string;
  originalInput: string;
}) {
  const { owner, receipt, originalInput } = params;
  const repo = owner.worktree.repoRoot;
  const { loadStagedWorkspaceManifest } = await import("./workspace-manifest-worker.js");
  const { serializeWorkerWorkspaceManifest } = await import("./workspace-manifest.js");
  const { expireLocalWorkspaceProjection } = await import("./local-workspace-projection.js");
  const archived = await loadStagedWorkspaceManifest(repo, receipt, undefined, [originalInput]);
  const replaceBaseline = async (rawManifest: string) => {
    await withLocalWorkspaceStore({ worktreeId: owner.worktree.id }, async (store) => {
      await store.update(store.get()!, {}, undefined, {
        rawManifest,
        manifestRef: `sha256:${createHash("sha256").update(rawManifest).digest("hex")}`,
        buildCacheInputs: archived.current.buildCacheInputs ?? [],
      });
    });
  };
  await replaceBaseline(
    serializeWorkerWorkspaceManifest({
      ...archived.current,
      entries: archived.current.entries.filter((entry) => entry.path !== "source.txt"),
    }),
  );
  const retireSnapshot = vi.fn();
  await expect(
    expireLocalWorkspaceProjection({
      worktree: getRegistryWorktree(process.env, owner.worktree.id)!,
      env: process.env,
      assertCurrent: () => {},
      retireSnapshot,
    }),
  ).rejects.toThrow("Archive retention receipt changed");
  expect(retireSnapshot).not.toHaveBeenCalled();
  await replaceBaseline(archived.baseManifestRaw);
}

export async function proveArchivedInputRetention(
  owner: LocalWorkspaceOwner,
  service: ManagedWorktreeService,
) {
  const canonical = owner.worktree.path;
  const gitOwner = await import("../../agents/worktrees/git.js");
  const projection = await prepare(owner);
  const originalAdmission = (await readLocalWorkspaceProjection(owner.worktree.id))!
    .source_paths_json;
  const input = ".artifacts/build-cache-inputs/node_modules/late-original.json";
  expect(JSON.parse(originalAdmission)).not.toContain(input);
  await writeText(canonical, ".gitignore", ".env.local\n.artifacts/\n");
  await fs.mkdir(path.dirname(path.join(canonical, input)), { recursive: true });
  await writeText(canonical, input, "host-admitted input\n");
  await gitOwner.requireGit(canonical, ["add", "--force", "--", input]);
  await prepare(owner);
  await expectText(projection, input, "host-admitted input\n");
  const removed = await service.remove({ id: owner.worktree.id, reason: "legacy-admission-probe" });
  expect(removed.removed).toBe(true);
  expect(
    await gitOwner.requireGit(owner.worktree.repoRoot, [
      "ls-tree",
      "-r",
      "--name-only",
      removed.snapshotRef!,
    ]),
  ).toContain(input);
  await withLocalWorkspaceStore({ worktreeId: owner.worktree.id }, async (store) => {
    await store.update(store.get()!, { source_paths_json: originalAdmission });
  });
  await closeOpenClawStateDatabaseAsync();
  owner.worktree = await service.restore({ id: owner.worktree.id });
  expect(owner.worktree.snapshotRef).toBeTruthy();
  await prepare(owner);
  await expectText(projection, input, "host-admitted input\n");
  expect(await gitOwner.requireGit(canonical, ["ls-files"])).not.toContain(input);
  const generated = ".artifacts/build-cache-inputs/generated-after-restore.json";
  await writeText(projection, generated, "new disposable cache\n");
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    await fs.chmod(path.join(projection, generated), 0);
  }
  await writeText(projection, input, "restored authored edit\n");
  const inventory = vi.spyOn(gitOwner, "requireGitBuffer");
  await synchronize(owner);
  expect(
    inventory.mock.calls.filter(([, args]) => ["ls-files", "ls-tree"].includes(args[0]!)),
  ).toEqual([]);
  inventory.mockRestore();
  await expectText(canonical, input, "restored authored edit\n");
  await expectMissing(canonical, generated);
}

export async function proveCorruptRetiredBaselineRejected(
  owner: LocalWorkspaceOwner,
  receipt: string,
  originalInput: string,
) {
  const { loadStagedWorkspaceManifest } = await import("./workspace-manifest-worker.js");
  const { expireLocalWorkspaceProjection } = await import("./local-workspace-projection.js");
  const original = (await readLocalWorkspaceProjection(owner.worktree.id))!;
  const { requireGit } = await import("../../agents/worktrees/git.js");
  const expectedReceipt = await requireGit(owner.worktree.repoRoot, [
    "rev-parse",
    "--verify",
    receipt,
  ]);
  const snapshotRef = getRegistryWorktree(process.env, owner.worktree.id)!.snapshotRef;
  const archived = await loadStagedWorkspaceManifest(owner.worktree.repoRoot, receipt, undefined, [
    originalInput,
  ]);
  const patch = (values: {
    baseline_json: string | null;
    baseline_ref: string | null;
    tree_root_digest: typeof original.tree_root_digest;
  }) =>
    withLocalWorkspaceStore({ worktreeId: owner.worktree.id }, (store) =>
      store.update(store.get()!, values),
    );
  await patch({
    baseline_json: archived.baseManifestRaw + " ",
    baseline_ref: archived.baseManifestRef,
    tree_root_digest: null,
  });
  const gitWorker = await import("../../infra/git-worker.js");
  const { nativeWorktreeFilesystem } = await import("../../agents/worktrees/filesystem-native.js");
  const operations = vi.spyOn(gitWorker, "runGitWorkerOperation");
  const remove = vi.spyOn(nativeWorktreeFilesystem, "remove");
  const retireSnapshot = vi.fn();
  try {
    await expect(
      expireLocalWorkspaceProjection({
        worktree: getRegistryWorktree(process.env, owner.worktree.id)!,
        env: process.env,
        assertCurrent: () => {},
        retireSnapshot,
      }),
    ).rejects.toThrow("Worker workspace manifest digest does not match its reference");
    expect(
      operations.mock.calls.filter(([command]) => command.type === "workspace.manifest.paths"),
    ).toHaveLength(1);
    expect(retireSnapshot).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(await readLocalWorkspaceProjection(owner.worktree.id)).toBeDefined();
    await expect(fs.stat(original.projection_path)).resolves.toBeDefined();
    expect(getRegistryWorktree(process.env, owner.worktree.id)?.snapshotRef).toBe(snapshotRef);
    expect(await requireGit(owner.worktree.repoRoot, ["rev-parse", "--verify", receipt])).toBe(
      expectedReceipt,
    );
  } finally {
    operations.mockRestore();
    remove.mockRestore();
    await patch({
      baseline_json: original.baseline_json,
      baseline_ref: original.baseline_ref,
      tree_root_digest: original.tree_root_digest,
    });
  }
}
