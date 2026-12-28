import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { expect, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import type { SandboxBackendHandle } from "../../agents/sandbox/backend-handle.types.js";
import { requireGit } from "../../agents/worktrees/git.js";
import { stagedInputDirectory, STAGED_INPUT_GITIGNORE } from "../../media/staged-inputs.js";
import { executeExistingOpenClawStateRead } from "../../state/openclaw-state-db-readonly.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import {
  readSettledLocalWorkspaceProjection,
  withLocalWorkspaceProjection,
} from "./local-workspace-projection.js";
import * as workspaceStore from "./local-workspace-store.js";
import { withLocalWorkspaceStore } from "./local-workspace-store.js";
import {
  observeLocalWorkspaceStoreSql,
  readLocalWorkspaceProjection,
} from "./local-workspace-store.test-support.js";
import type { LocalWorkspaceOwner } from "./local-workspace-types.js";
import { parseWorkerWorkspaceManifest } from "./workspace-manifest.js";

const prepare = (owner: LocalWorkspaceOwner) =>
  withLocalWorkspaceProjection(owner, (state) => state.prepare());
const synchronize = (owner: LocalWorkspaceOwner) =>
  withLocalWorkspaceProjection(owner, (state) => state.synchronize("canonical"));
const writeText = (directory: string, relative: string, data: string) =>
  fs.writeFile(path.join(directory, relative), data);
const expectText = async (directory: string, relative: string, expected: string) =>
  expect(await fs.readFile(path.join(directory, relative), "utf8")).toBe(expected);
export const expectMissing = async (directory: string, ...parts: string[]) =>
  expect(fs.stat(path.join(directory, ...parts))).rejects.toMatchObject({ code: "ENOENT" });

export function observeAcknowledgedUpdate(
  observe: (row: workspaceStore.LocalWorkspaceProjection) => void,
) {
  const withStore = workspaceStore.withLocalWorkspaceStore;
  return vi.spyOn(workspaceStore, "withLocalWorkspaceStore").mockImplementation((params, run) =>
    withStore(params, (store) =>
      run({
        ...store,
        update: async (row, patch, authority, manifest) => {
          const acknowledged = await store.update(row, patch, authority, manifest);
          observe(acknowledged);
          return acknowledged;
        },
      }),
    ),
  );
}

export async function proveWorkerOwnedIncrementalWorkspace(owner: LocalWorkspaceOwner) {
  using cleanup = new DisposableStack();
  const sql = observeLocalWorkspaceStoreSql();
  cleanup.defer(sql.restore);
  sql.calibrate();
  const projection = await prepare(owner);
  await writeText(projection, "source.txt", "worker-persisted edit\n");
  const readFastState = () =>
    Promise.all([
      executeExistingOpenClawStateRead(
        {},
        { type: "config.health.read", input: undefined },
        { current: true, live: true },
      ),
      executeExistingOpenClawStateRead(
        {},
        { type: "subagents.runs", scope: { kind: "ids", runIds: ["synthetic-missing-run"] } },
        { current: true, live: true },
      ),
      executeExistingOpenClawStateRead(
        {},
        { type: "deliveryQueue.outbound", mode: "pending" },
        { current: true, live: true },
      ),
    ]);
  const expectedReads = await readFastState();
  expect(expectedReads.map((reply) => reply?.type)).toEqual([
    "config.health.read",
    "subagents.runs",
    "deliveryQueue.outbound",
  ]);
  let synchronized = false;
  const synchronizing = synchronize(owner).finally(() => {
    synchronized = true;
  });
  const reading = (async () => {
    for (;;) {
      expect(await readFastState()).toEqual(expectedReads);
      if (synchronized) {
        return;
      }
    }
  })();
  await Promise.allSettled([synchronizing, reading]);
  await synchronizing;
  await reading;
  await expectText(owner.worktree.path, "source.txt", "worker-persisted edit\n");
  await withLocalWorkspaceStore({ worktreeId: owner.worktree.id }, async (store) => {
    expect(store.get()!.baseline_json).toBeNull();
    const baseline = await store.manifest(store.get()!, { kind: "materialize" });
    assert(baseline.kind === "materialize", "Expected complete baseline at publication");
    const manifest = parseWorkerWorkspaceManifest(baseline.rawManifest, baseline.manifestRef);
    expect(manifest.entries.find((entry) => entry.path === "source.txt")).toMatchObject({
      type: "file",
      sha256: createHash("sha256").update("worker-persisted edit\n").digest("hex"),
    });
  });
  sql.expectIdle();
}

export async function proveIncrementalWorkspaceEdits(owner: LocalWorkspaceOwner) {
  const canonical = owner.worktree.path;
  const projection = await prepare(owner);
  await writeText(projection, "rename.txt", "rename me\n");
  await writeText(projection, "delete.txt", "delete me\n");
  await synchronize(owner);
  const previous = (await readLocalWorkspaceProjection(owner.worktree.id))!.baseline_ref;
  const before = await fs.stat(path.join(projection, "source.txt"));
  await writeText(projection, "source.txt", "modified\n");
  await fs.utimes(path.join(projection, "source.txt"), before.atime, before.mtime);
  await fs.rename(path.join(projection, "rename.txt"), path.join(projection, "renamed.txt"));
  await fs.chmod(path.join(projection, "renamed.txt"), 0o755);
  await fs.unlink(path.join(projection, "delete.txt"));
  await fs.symlink("source.txt", path.join(projection, "link"));
  await closeOpenClawStateDatabaseAsync();
  await synchronize(owner);
  await expectText(canonical, "source.txt", "modified\n");
  await expectText(canonical, "renamed.txt", "rename me\n");
  await expectMissing(canonical, "rename.txt");
  await expectMissing(canonical, "delete.txt");
  expect((await fs.stat(path.join(canonical, "renamed.txt"))).mode & 0o111).not.toBe(0);
  expect(await fs.readlink(path.join(canonical, "link"))).toBe("source.txt");
  expect(await readLocalWorkspaceProjection(owner.worktree.id)).toMatchObject({
    baseline_json: null,
    checkpoint_json: null,
    pending_ref: null,
  });
  expect((await readLocalWorkspaceProjection(owner.worktree.id))!.baseline_ref).not.toBe(previous);
  await prepare(owner);
  await expectText(projection, "source.txt", "modified\n");
}

export async function proveHostAdmittedBuildInputs(owner: LocalWorkspaceOwner) {
  const canonical = owner.worktree.path;
  const inputs = [
    ".artifacts/build-all-cache/compile/outputs/dist/authored.txt",
    ".artifacts/build-cache-inputs/authored.json",
  ];
  await writeText(canonical, ".gitignore", ".env.local\n.artifacts/\n");
  for (const entryPath of inputs) {
    await fs.mkdir(path.dirname(path.join(canonical, entryPath)), { recursive: true });
    await writeText(canonical, entryPath, "original input\n");
  }
  await requireGit(canonical, ["add", "--force", "--", ...inputs]);
  const projection = await prepare(owner);
  for (const entryPath of inputs) {
    await expectText(projection, entryPath, "original input\n");
    await writeText(projection, entryPath, "guest input edit\n");
  }
  const cache = ".artifacts/build-all-cache/other/outputs/generated.js";
  await fs.mkdir(path.dirname(path.join(projection, cache)), { recursive: true });
  await writeText(projection, cache, "disposable cache\n");
  await requireGit(projection, ["add", "--force", "--", cache]);
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    await fs.chmod(path.join(projection, cache), 0);
  }
  await synchronize(owner);
  await closeOpenClawStateDatabaseAsync();
  await prepare(owner);
  for (const entryPath of inputs) {
    await expectText(canonical, entryPath, "guest input edit\n");
    await expectText(projection, entryPath, "guest input edit\n");
  }
  await expectMissing(canonical, cache);
  await writeText(canonical, inputs[0]!, "human input edit\n");
  await writeText(projection, inputs[0]!, "conflicting guest edit\n");
  await expect(synchronize(owner)).rejects.toThrow("conflict");
  await expectText(canonical, inputs[0]!, "human input edit\n");
  await writeText(canonical, inputs[0]!, "guest input edit\n");
  await withLocalWorkspaceProjection(owner, (state) => state.settle());
  await expectText(canonical, inputs[0]!, "conflicting guest edit\n");
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    await fs.chmod(path.join(projection, inputs[1]!), 0);
    try {
      await expect(synchronize(owner)).rejects.toThrow("EACCES");
    } finally {
      await fs.chmod(path.join(projection, inputs[1]!), 0o644);
    }
  }
}

export async function proveStagedInputCheckpointOwnership(owner: LocalWorkspaceOwner) {
  const projection = await prepare(owner);
  const directory = stagedInputDirectory(randomUUID());
  await fs.mkdir(path.join(projection, directory, "node_modules"), { recursive: true });
  await writeText(projection, `${directory}/.gitignore`, STAGED_INPUT_GITIGNORE);
  const input = `${directory}/node_modules/input.txt`;
  await writeText(projection, input, "first input\n");
  await synchronize(owner);
  await writeText(projection, input, "edited input\n");
  await synchronize(owner);
  await expectText(owner.worktree.path, input, "edited input\n");
  await prepare(owner);
  await expectText(projection, input, "edited input\n");
}

export async function prepareSandboxCheckpointFixture(
  owner: LocalWorkspaceOwner & Partial<Disposable>,
  assertCurrent?: () => void,
  signal?: AbortSignal,
  checkReuseInBackground?: boolean,
) {
  const projectionOwner = await import("./local-workspace-projection.js");
  const { prepareLocalSandboxWorkspace } = await import("../../agents/sandbox/local-workspace.js");
  const { resolveSandboxConfigForAgent } = await import("../../agents/sandbox/config.js");
  vi.spyOn(projectionOwner, "resolveLocalWorkspaceOwner").mockResolvedValue({
    ...owner,
    [Symbol.dispose]: owner[Symbol.dispose] ?? (() => {}),
  });
  const projection = await prepareLocalSandboxWorkspace({
    cfg: { worktreeAcceleration: false },
    agentId: owner.agentId,
    sessionKey: owner.sessionKey,
    workspaceDir: owner.worktree.path,
    sandbox: resolveSandboxConfigForAgent({}, owner.agentId),
    assertCurrent,
    signal,
    checkReuseInBackground,
  });
  assert(projection, "Expected managed projection");
  return projection;
}

async function withHeldWorkspaceLease(
  owner: LocalWorkspaceOwner,
  run: (release: () => Promise<void>) => Promise<void>,
) {
  const lease = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const holder = workspaceStore.withLocalWorkspaceStore(
    { ...owner, worktreeId: owner.worktree.id },
    async () => {
      held.resolve();
      await lease.promise;
    },
  );
  const release = async () => {
    lease.resolve();
    await holder;
  };
  try {
    await Promise.race([held.promise, holder]);
    await run(release);
  } finally {
    await release();
  }
}

export async function proveBackgroundReuseCheck(owner: LocalWorkspaceOwner) {
  {
    using first = await prepareSandboxCheckpointFixture(owner);
    await expectText(first.workspaceDir, "source.txt", "original\n");
  }
  await fs.writeFile(path.join(owner.worktree.path, "source.txt"), "host edit\n");
  await withHeldWorkspaceLease(owner, async (release) => {
    using sandbox = await prepareSandboxCheckpointFixture(owner, undefined, undefined, true);
    await expectText(sandbox.workspaceDir, "source.txt", "original\n");
    const command = sandbox.provision(() =>
      fs.readFile(path.join(sandbox.workspaceDir, "source.txt"), "utf8"),
    );
    await release();
    expect(await command).toBe("host edit\n");
  });
}

export async function proveMissingSkillFolderWaitsForReuseCheck(owner: LocalWorkspaceOwner) {
  let copy: string;
  {
    using first = await prepareSandboxCheckpointFixture(owner);
    copy = first.workspaceDir;
  }
  for (const root of [owner.worktree.path, copy]) {
    await fs.rm(path.join(root, "skills"), { recursive: true, force: true });
  }
  await fs.writeFile(path.join(owner.worktree.path, "source.txt"), "host edit\n");
  await fs.writeFile(path.join(copy, "source.txt"), "guest edit\n");
  await withHeldWorkspaceLease(owner, async (release) => {
    let settled = false;
    const turn = prepareSandboxCheckpointFixture(owner, undefined, undefined, true).finally(() => {
      settled = true;
    });
    const rejected = expect(turn).rejects.toThrow("conflict");
    await setTimeout(200);
    expect(settled).toBe(false);
    await expectMissing(copy, "skills");
    await release();
    await rejected;
  });
  await expectMissing(copy, "skills");
  await expectText(copy, "source.txt", "guest edit\n");
  await fs.writeFile(path.join(owner.worktree.path, "source.txt"), "guest edit\n");
  using settled = await prepareSandboxCheckpointFixture(owner, undefined, undefined, true);
  await expectText(settled.workspaceDir, "source.txt", "guest edit\n");
}

export async function proveReuseCheckSurvivesEndedTurn(owner: LocalWorkspaceOwner) {
  {
    using first = await prepareSandboxCheckpointFixture(owner);
    await expectText(first.workspaceDir, "source.txt", "original\n");
  }
  await withHeldWorkspaceLease(owner, async (release) => {
    let ended = false;
    const assertFirstTurn = () => {
      if (ended) {
        throw new Error("first turn ended");
      }
    };
    using firstTurn = await prepareSandboxCheckpointFixture(
      owner,
      assertFirstTurn,
      undefined,
      true,
    );
    using secondTurn = await prepareSandboxCheckpointFixture(owner, undefined, undefined, true);
    const firstCommand = expect(firstTurn.provision(async () => "ran")).rejects.toThrow(
      "first turn ended",
    );
    const secondCommand = secondTurn.provision(async () => "ran");
    ended = true;
    await release();
    await firstCommand;
    expect(await secondCommand).toBe("ran");
  });
}

export async function proveSharedSandboxCheckpoints(
  owner: LocalWorkspaceOwner,
  signal: AbortSignal,
) {
  using first = await prepareSandboxCheckpointFixture(owner);
  using second = await prepareSandboxCheckpointFixture(owner);
  const withStore = workspaceStore.withLocalWorkspaceStore;
  const scans: string[] = [];
  let beforeRun: (() => Promise<void>) | undefined;
  let afterScan: (() => Promise<void>) | undefined;
  vi.spyOn(workspaceStore, "withLocalWorkspaceStore").mockImplementation((params, run) =>
    withStore(params, async (store) => {
      await beforeRun?.();
      return await run({
        ...store,
        manifest: async (row, action) => {
          const result = await store.manifest(row, action);
          if (
            (action.kind === "scan" || action.kind === "probe") &&
            action.target === "canonical"
          ) {
            scans.push(action.prehash ? "live" : action.kind);
            await afterScan?.();
          }
          return result;
        },
      });
    }),
  );
  for (const phase of ["waiting", "captured", "known mutation"] as const) {
    const entered = createDeferred();
    const released = createDeferred();
    const pause = async () => {
      beforeRun = undefined;
      afterScan = undefined;
      entered.resolve();
      await released.promise;
    };
    beforeRun = phase !== "captured" ? pause : undefined;
    afterScan = phase === "captured" ? pause : undefined;
    scans.length = 0;
    if (phase === "waiting") {
      await writeText(first.workspaceDir, "source.txt", "shared checkpoint\n");
    }
    const initial = first.checkpoint();
    let later: Promise<void> | undefined;
    let results: PromiseSettledResult<void | undefined>[];
    try {
      await withinTest(
        awaitGateBeforeSettlement(entered.promise, initial, "Checkpoint did not reach its gate"),
        signal,
      );
      if (phase === "captured") {
        await writeText(second.workspaceDir, "late.txt", "write after capture\n");
      }
      later = second.checkpoint(phase === "known mutation" ? { knownMutation: true } : undefined);
    } finally {
      released.resolve();
      results = await Promise.allSettled([initial, later]);
    }
    expect(results[0]).toEqual({ status: "fulfilled", value: undefined });
    expect(results[1]).toEqual({ status: "fulfilled", value: undefined });
    expect.soft(scans).toEqual(phase === "waiting" ? ["live", "scan"] : ["live", "live", "scan"]);
    await expectText(owner.worktree.path, "source.txt", "shared checkpoint\n");
    if (phase === "captured") {
      await expectText(owner.worktree.path, "late.txt", "write after capture\n");
    }
  }
}

export async function proveSandboxMutationCheckpoints(owner: LocalWorkspaceOwner) {
  const { bindLocalSandboxWorkspace } = await import("../../agents/sandbox/local-workspace.js");
  const { createSandboxTestContext } = await import("../../agents/sandbox/test-fixtures.js");
  const { createHostSandboxFsBridge } =
    await import("../../agents/test-helpers/host-sandbox-fs-bridge.js");
  const { createSandboxedWriteTool } = await import("../../agents/agent-tools.read.js");
  const { createApplyPatchTool } = await import("../../agents/apply-patch.js");
  using projection = await prepareSandboxCheckpointFixture(owner);
  const backend: SandboxBackendHandle = {
    id: "docker",
    runtimeId: "file-checkpoint-fixture",
    runtimeLabel: "file-checkpoint-fixture",
    workdir: "/workspace",
    buildExecSpec: async () => {
      throw new Error("Unexpected command execution");
    },
    runShellCommand: async () => {
      throw new Error("Unexpected shell execution");
    },
  };
  const bridge = createHostSandboxFsBridge(projection.workspaceDir);
  const sandbox = createSandboxTestContext({
    overrides: { workspaceDir: projection.workspaceDir, backend, fsBridge: bridge },
  });
  bindLocalSandboxWorkspace(sandbox, projection);
  const write = createSandboxedWriteTool({ root: projection.workspaceDir, bridge });
  const patch = createApplyPatchTool({
    cwd: projection.workspaceDir,
    sandbox: {
      root: projection.workspaceDir,
      bridge,
      workspaceMounts: bridge.pathMappings,
    },
  });
  const withStore = workspaceStore.withLocalWorkspaceStore;
  const scans: string[] = [];
  vi.spyOn(workspaceStore, "withLocalWorkspaceStore").mockImplementation((params, run) =>
    withStore(params, (store) =>
      run({
        ...store,
        manifest: async (row, action) => {
          if (action.kind === "scan" && !action.prehash) {
            scans.push(action.target);
          }
          return await store.manifest(row, action);
        },
      }),
    ),
  );
  await write.execute("nested-write", { path: "written/nested/file.txt", content: "written\n" });
  await expectText(owner.worktree.path, "written/nested/file.txt", "written\n");
  expect.soft(scans).toEqual(["canonical"]);
  scans.length = 0;

  await writeText(projection.workspaceDir, "source.txt", "fresh guest edit\n");
  await patch.execute("nested-patch", {
    input: "*** Begin Patch\n*** Add File: patched/nested/file.txt\n+patched\n*** End Patch",
  });
  await expectText(owner.worktree.path, "source.txt", "fresh guest edit\n");
  await expectText(owner.worktree.path, "patched/nested/file.txt", "patched\n");
  await expectText(owner.worktree.path, "written/nested/file.txt", "written\n");
  expect.soft(scans).toEqual(["canonical"]);
  expect(await readLocalWorkspaceProjection(owner.worktree.id)).toMatchObject({
    pending_ref: null,
    pending_target: null,
    journal_json: null,
  });
}

export async function prepareLocalWorkspaceArchiveFixture(
  owner: LocalWorkspaceOwner,
  provisionedPaths: string[] = [],
) {
  const [registry, { ManagedWorktreeService, SNAPSHOT_RETENTION_MS }] = await Promise.all([
    import("../../agents/worktrees/registry.js"),
    import("../../agents/worktrees/service.js"),
  ]);
  const service = new ManagedWorktreeService();
  owner.worktree.repoFingerprint = (
    await service.resolveRepositoryIdentity(owner.worktree.path)
  ).fingerprint;
  await registry.insertRegistryWorktree(process.env, owner.worktree, { provisionedPaths });
  return { service, registry, retentionMs: SNAPSHOT_RETENTION_MS };
}

export async function proveWorkerOwnedArchive(owner: LocalWorkspaceOwner) {
  const { service } = await prepareLocalWorkspaceArchiveFixture(owner);
  const projection = await prepare(owner);
  const snapshot = await requireGit(owner.worktree.repoRoot, ["rev-parse", "HEAD"]);
  const mergeHead = await requireGit(owner.worktree.path, [
    "rev-parse",
    "--git-path",
    "MERGE_HEAD",
  ]);
  const mergePath = path.resolve(owner.worktree.path, mergeHead);
  await fs.writeFile(mergePath, `${snapshot}\n`);
  const withStore = workspaceStore.withLocalWorkspaceStore;
  const manifestActions: string[] = [];
  const observeManifest = vi
    .spyOn(workspaceStore, "withLocalWorkspaceStore")
    .mockImplementation((params, run) =>
      withStore(params, (store) =>
        run({
          ...store,
          manifest: async (row, action) => {
            manifestActions.push(action.kind);
            return await store.manifest(row, action);
          },
        }),
      ),
    );
  await expect(service.remove({ id: owner.worktree.id, reason: "idle-gc" })).rejects.toThrow(
    "Workspace integration is pending",
  );
  const blocked = await service.gc({ readOwnerState: () => "idle" });
  expect(blocked).toMatchObject({
    outcome: "deferred",
    removed: [],
    failedCount: 0,
    protectedCount: 1,
    protectionReasons: { "pending-merge": 1 },
    issues: [
      {
        id: owner.worktree.id,
        stage: "idle",
        outcome: "deferred",
        reason: expect.stringContaining("Workspace integration is pending"),
      },
    ],
  });
  const git = await import("../../agents/worktrees/git.js");
  const runGit = git.runGit;
  const fault = vi.spyOn(git, "runGit").mockImplementation(async (cwd, args, options) => {
    const result = await runGit(cwd, args, options);
    return cwd === owner.worktree.path && args.join(" ") === "rev-parse --verify --quiet MERGE_HEAD"
      ? { ...result, code: 128, stdout: "", stderr: "cannot read merge state" }
      : result;
  });
  try {
    expect(await service.gc({ readOwnerState: () => "idle" })).toMatchObject({
      outcome: "partial",
      removed: [],
      failedCount: 1,
      protectedCount: 0,
      issues: [
        {
          stage: "idle",
          outcome: "failed",
          reason: expect.stringContaining("cannot read merge state"),
        },
      ],
    });
  } finally {
    fault.mockRestore();
  }
  observeManifest.mockRestore();
  expect(manifestActions).toEqual([]);
  expect(
    await requireGit(owner.worktree.repoRoot, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/openclaw/snapshots/",
    ]),
  ).toBe("");
  expect(
    (await service.listRegistryRecords()).find((record) => record.id === owner.worktree.id)
      ?.snapshotRef,
  ).toBeUndefined();
  expect(await fs.readFile(mergePath, "utf8")).toBe(`${snapshot}\n`);
  expect(await fs.readFile(path.join(projection, "source.txt"), "utf8")).toBe(
    await fs.readFile(path.join(owner.worktree.path, "source.txt"), "utf8"),
  );
  await fs.unlink(mergePath);
  const before = await readLocalWorkspaceProjection(owner.worktree.id);
  const source = path.join(projection, "source.txt");
  const original = await fs.readFile(source);
  for (const change of ["edit", "delete", "add", "symlink"] as const) {
    const added = path.join(projection, "new.txt");
    const saved = `${projection}-saved`;
    if (change === "symlink") {
      await fs.rename(projection, saved);
      await fs.symlink(saved, projection, "junction");
    } else if (change === "delete") {
      await fs.unlink(source);
    } else {
      await fs.writeFile(change === "edit" ? source : added, "changed\n");
    }
    try {
      await expect(
        withLocalWorkspaceProjection(owner, async (state) => state.archiveSnapshot(snapshot)),
      ).rejects.toThrow(
        change === "symlink"
          ? "Local sandbox workspace directory changed"
          : "Local workspace changed before archive capture",
      );
      expect((await readLocalWorkspaceProjection(owner.worktree.id))?.baseline_ref).toBe(
        before?.baseline_ref,
      );
    } finally {
      if (change === "symlink") {
        await fs.unlink(projection);
        await fs.rename(saved, projection);
      } else if (change === "add") {
        await fs.unlink(added);
      } else {
        await fs.writeFile(source, original);
      }
    }
  }
  const manifests = await import("./workspace-manifest.js");
  const parse = vi.spyOn(manifests, "parseWorkerWorkspaceManifest");
  expect((await service.gc({ readOwnerState: () => "active" })).removed).toEqual([]);
  expect((await fs.stat(owner.worktree.path)).isDirectory()).toBe(true);
  expect(parse).not.toHaveBeenCalled();
  expect((await service.gc()).removed).toContain(owner.worktree.id);
  await expectMissing(owner.worktree.path, "");
  expect(parse).not.toHaveBeenCalled();
}

export async function proveLosslessRemovalKeepsPendingIntegration(owner: LocalWorkspaceOwner) {
  const { service } = await prepareLocalWorkspaceArchiveFixture(owner);
  await prepare(owner);
  await requireGit(owner.worktree.path, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  const snapshot = await requireGit(owner.worktree.repoRoot, ["rev-parse", "HEAD"]);
  const mergePath = path.resolve(
    owner.worktree.path,
    await requireGit(owner.worktree.path, ["rev-parse", "--git-path", "MERGE_HEAD"]),
  );
  await fs.writeFile(mergePath, `${snapshot}\n`);
  const read = async () =>
    (await service.listRegistryRecords()).find((record) => record.id === owner.worktree.id);

  const reported: unknown[] = [];
  const onCleanup = (cleanup: unknown) => void reported.push(cleanup);
  expect(await service.removeIfLossless(owner.worktree.id, { onCleanup })).toBe(false);
  expect(reported).toEqual([
    {
      outcome: "retained-busy",
      at: expect.any(Number),
      reason: expect.stringContaining("Finish the original github_publish prepare_pr"),
    },
  ]);
  expect((await read())?.runEndCleanup).toMatchObject({ outcome: "retained-busy" });
  expect((await read())?.removedAt).toBeUndefined();
  expect((await fs.stat(owner.worktree.path)).isDirectory()).toBe(true);
  expect(await fs.readFile(mergePath, "utf8")).toBe(`${snapshot}\n`);

  await fs.unlink(mergePath);
  expect(await service.removeIfLossless(owner.worktree.id)).toBe(true);
  await expectMissing(owner.worktree.path, "");
}

export async function proveSetupInputsAreCheckedFirst(owner: LocalWorkspaceOwner) {
  using sandbox = await prepareSandboxCheckpointFixture(owner);
  const source = (...parts: string[]) => path.join(owner.worktree.path, ...parts);
  const copy = (...parts: string[]) => path.join(sandbox.workspaceDir, ...parts);
  const expectEarly = async (early: boolean, cwd?: string) =>
    expect(await readSettledLocalWorkspaceProjection(owner, cwd)).toBe(
      early ? sandbox.workspaceDir : undefined,
    );
  await expectEarly(true);

  const parent = path.dirname(sandbox.workspaceDir);
  await fs.rename(parent, `${parent}-moved`);
  await fs.symlink(`${parent}-moved`, parent);
  await expectEarly(false);
  await fs.rm(parent);
  await fs.rename(`${parent}-moved`, parent);
  await expectEarly(true);

  await fs.writeFile(source("pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  await expectEarly(false);
  await fs.symlink(source("pnpm-lock.yaml"), copy("pnpm-lock.yaml"));
  await expectEarly(false);
  await fs.rm(copy("pnpm-lock.yaml"));
  await fs.copyFile(source("pnpm-lock.yaml"), copy("pnpm-lock.yaml"));
  await expectEarly(true);
  await fs.chmod(source("pnpm-lock.yaml"), 0o755);
  await expectEarly(process.platform === "win32");
  await fs.chmod(source("pnpm-lock.yaml"), 0o644);
  await expectEarly(true);

  for (const root of [source, copy]) {
    await fs.writeFile(root("pnpm-lock.yaml"), "");
  }
  await expectEarly(true);
  for (const [removed, kept] of [
    [source, copy],
    [copy, source],
  ] as const) {
    await fs.rm(removed("pnpm-lock.yaml"));
    await expectEarly(false);
    await fs.copyFile(kept("pnpm-lock.yaml"), removed("pnpm-lock.yaml"));
  }

  for (const root of [source, copy]) {
    await fs.mkdir(root("docs"), { recursive: true });
    await fs.symlink("config.json", root("docs", "docs.json"));
  }
  await expectEarly(false);
  for (const root of [source, copy]) {
    await fs.rm(root("docs", "docs.json"));
    await fs.writeFile(root("docs", "docs.json"), "{}\n");
  }
  await expectEarly(true);
  await fs.rename(source("docs"), source("manual"));
  await fs.symlink("manual", source("docs"));
  await expectEarly(false);
  await fs.rm(source("docs"));
  await fs.rename(source("manual"), source("docs"));
  await expectEarly(true);

  for (const root of [source, copy]) {
    await fs.rm(root("skills"), { recursive: true, force: true });
  }
  await expectEarly(false);
  await fs.writeFile(copy("skills"), "tracked file\n");
  await expectEarly(false);
  await fs.writeFile(source("skills"), "tracked file\n");
  await expectEarly(true);
  for (const root of [source, copy]) {
    await fs.rm(root("skills"));
  }
  await fs.mkdir(copy("skills"));
  await expectEarly(true);

  const app = path.join("packages", "app");
  await expectEarly(true, app);
  for (const root of [source, copy]) {
    await fs.mkdir(root(app, "docs"), { recursive: true });
  }
  await expectEarly(true, app);
  await fs.writeFile(copy(app, "docs", "docs.json"), "{}\n");
  await expectEarly(false, app);
  await expectEarly(true);
}
