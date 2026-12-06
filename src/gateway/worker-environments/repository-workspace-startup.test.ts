import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createGitHubReadIdentity } from "../../agents/github-read-identity.js";
import {
  captureManifest,
  readWorkspaceManifest,
} from "../../node-host/node-worker-workspace-commands.js";
import { NodeWorkerWorkspaceRuntime } from "../../node-host/node-worker-workspace.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { getSessionRepositoryWorkspaceStore } from "../../state/session-repository-workspaces.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createNodeWorkerWorkspaceActions } from "./node-worker-workspace-actions.js";
import { createNodeWorkspaceTransferService } from "./node-workspace-transfer-service.js";
import { startNodeWorkspaceTransferTestServer } from "./node-workspace-transfer.test-support.js";
import { removeNodeWorkspaceUpload } from "./node-workspace-upload-reader.js";
import {
  prepareRepositoryCheckpoint,
  preparedRepositoryArtifactPath,
  readPreparedRepositoryCheckpoint,
  removePreparedRepositoryArtifacts,
} from "./prepared-repository-checkpoint.js";
import { prepareRepositoryGitHubIdentity } from "./repository-github-identity.js";
import { syncSessionRepositoryWorkspace } from "./repository-workspace-startup.js";
import {
  stageSessionRepositoryCheckpoint,
  withSessionRepositoryCheckpoint,
  withSessionRepositoryPublicationCheckpoint,
} from "./session-repository-checkpoints.js";
import type {
  WorkerTunnelHandle,
  WorkerWorkspaceReconcileRequest,
  WorkerWorkspaceSyncResult,
} from "./tunnel-contract.js";
import { captureWorkspaceManifest } from "./workspace-manifest-worker.js";
import { serializeWorkerWorkspaceManifest } from "./workspace-manifest.js";
import { requireWorkspaceResultGit } from "./workspace-result-git.js";
import * as workspaceResults from "./workspace-result-staging.js";

// mock-isolation: Workspace startup supplies a synthetic identity without credential discovery.
vi.mock("./repository-github-identity.js", () => ({ prepareRepositoryGitHubIdentity: vi.fn() }));

const session = {
  sessionId: "repository-session",
  sessionKey: "agent:main:repository-session",
  agentId: "main",
  generation: 3,
};
const gitAuthor = { name: "Repository Test", email: "repository@example.invalid" };
const token = "synthetic-repository-startup-token";
let state: OpenClawTestState | undefined;
let databasePath: string | undefined;
let nodeDatabasePath: string | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const pathname of [nodeDatabasePath, databasePath]) {
    if (pathname) {
      await closeOpenClawStateDatabaseByPathAsync(pathname);
    }
  }
  await state?.cleanup();
  state = undefined;
  databasePath = undefined;
  nodeDatabasePath = undefined;
});

async function fixture(runSetupScript = false, preparedNode = false) {
  state = await createOpenClawTestState({
    label: "repository-startup",
    layout: "state-only",
    env: { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" },
  });
  const nodeHome = state.path("node-home");
  const remote = preparedNode
    ? path.join(
        nodeHome,
        ".openclaw-worker",
        "prepared",
        "gateway-prepared",
        "c".repeat(64),
        "workspace",
      )
    : state.path("worker-checkout");
  await fs.mkdir(remote, { recursive: true, mode: 0o700 });
  await fs.chmod(remote, 0o700);
  await fs.writeFile(path.join(remote, "tracked.txt"), "pinned source\n");
  if (preparedNode) {
    await fs.writeFile(path.join(remote, ".gitignore"), "node_modules/\ndist/\n.artifacts/\n");
    await fs.mkdir(path.join(remote, ".openclaw"));
    await fs.writeFile(
      path.join(remote, ".openclaw", "worktree-setup.sh"),
      "#!/bin/sh\nexit 77\n",
      {
        mode: 0o755,
      },
    );
  }
  await requireWorkspaceResultGit(remote, ["init", "--quiet"]);
  await requireWorkspaceResultGit(remote, ["add", "."]);
  await requireWorkspaceResultGit(remote, [
    "-c",
    "user.name=Repository Test",
    "-c",
    "user.email=repository@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "-m",
    "source",
  ]);
  const baseCommit = await requireWorkspaceResultGit(remote, ["rev-parse", "HEAD"]);
  const base = await captureWorkspaceManifest({ root: remote, baseCommit });
  const store = getSessionRepositoryWorkspaceStore();
  databasePath = store.path;
  let current = true;
  const assertCurrent = () => {
    if (!current) {
      throw new Error("placement authority closed");
    }
  };
  const repository = await store.create({
    ...session,
    url: "https://github.com/example/project.git",
    requestedRef: "refs/tags/v1.2.3",
    runSetupScript,
    assertCurrent,
  });
  vi.mocked(prepareRepositoryGitHubIdentity)
    .mockReset()
    .mockResolvedValue(
      createGitHubReadIdentity({
        token,
        selection: { source: "system-configured", accountId: 42 },
        assertSelected: assertCurrent,
        readToken: async () => token,
      }),
    );
  const syncWorkspace = vi.fn<WorkerTunnelHandle["syncWorkspace"]>(async (request) => {
    if (request.source.kind !== "repository") {
      throw new Error("Expected repository source");
    }
    if (request.source.runSetupScript) {
      await fs.writeFile(path.join(remote, "setup.txt"), "setup complete\n");
    }
    const manifest = await captureWorkspaceManifest({ root: remote, baseCommit });
    return {
      mode: "repository",
      remoteWorkspaceDir: remote,
      baseCommit,
      baseManifestRef: base.manifestRef,
      manifestRef: manifest.manifestRef,
    };
  });
  const assertActive = vi.fn(async () => {});
  const resume = vi.fn(async () => {});
  const quiesceWorkspace = vi.fn<WorkerTunnelHandle["quiesceWorkspace"]>(async () => ({
    assertActive,
    resume,
  }));
  const verifyStable = vi.fn(async () => {});
  type RepositorySource = Extract<
    WorkerWorkspaceReconcileRequest["source"],
    { kind: "repository" }
  >;
  const publish = vi.fn(
    async (prepared: Awaited<ReturnType<RepositorySource["prepareCheckpoint"]>>) => {
      await prepared.publish();
    },
  );
  const reconcileWorkspace = vi.fn<WorkerTunnelHandle["reconcileWorkspace"]>(async (request) => {
    if (request.source.kind !== "repository") {
      throw new Error("Expected repository checkpoint");
    }
    const manifest = await captureWorkspaceManifest({ root: remote, baseCommit });
    const prepared = await request.source.prepareCheckpoint({
      stagingRoot: remote,
      baseManifestRaw: serializeWorkerWorkspaceManifest(base.manifest),
      currentManifestRaw: serializeWorkerWorkspaceManifest(manifest.manifest),
      baseManifestRef: base.manifestRef,
      currentManifestRef: manifest.manifestRef,
    });
    return {
      manifestRef: manifest.manifestRef,
      changed: manifest.manifestRef !== base.manifestRef,
      verifyStable,
      verifyLocalStable: () => prepared.verify(),
      publishStagedResult: () => publish(prepared),
      discardPreparedStagedResult: () => prepared.discard(),
    };
  });
  const tunnel: WorkerTunnelHandle = {
    environmentId: "repository-environment",
    ownerEpoch: 2,
    runWorkspaceCommand: vi.fn(),
    stop: vi.fn(),
    syncWorkspace,
    quiesceWorkspace,
    reconcileWorkspace,
  };
  const start = (extra: Partial<Parameters<typeof syncSessionRepositoryWorkspace>[0]> = {}) =>
    syncSessionRepositoryWorkspace({
      ...session,
      repository,
      tunnel,
      gitAuthor,
      assertCurrent,
      ...extra,
    });
  return {
    nodeHome,
    remote,
    store,
    repository,
    base,
    baseCommit,
    assertCurrent,
    start,
    syncWorkspace,
    quiesceWorkspace,
    reconcileWorkspace,
    assertActive,
    resume,
    verifyStable,
    publish,
    closeAuthority: () => {
      current = false;
    },
  };
}

it("accepts the initial SQLite and bare Git checkpoint before sync can finish or resume the worker", async () => {
  const f = await fixture(true);
  const entered = createDeferredCore();
  const release = createDeferredCore();
  f.publish.mockImplementationOnce(async (prepared) => {
    entered.resolve();
    await release.promise;
    await prepared.publish();
  });
  f.resume.mockImplementationOnce(async () => {
    expect((await f.store.get(f.repository.workspaceId))?.checkpointRef).toBeTruthy();
  });
  let finished = false;
  const phases: string[] = [];
  const pending = f
    .start({ runSetupScript: true, markPhase: (phase) => phases.push(phase) })
    .then((result) => {
      finished = true;
      return result;
    });
  try {
    await Promise.race([entered.promise, pending]);
    expect(finished).toBe(false);
    expect(f.resume).not.toHaveBeenCalled();
    expect(await f.store.get(f.repository.workspaceId)).toMatchObject({
      baseCommit: f.baseCommit,
      baseManifestHash: f.base.manifestRef,
      checkpointRef: null,
    });
  } finally {
    release.resolve();
    await pending;
  }
  const result = await pending;
  expect(phases).toEqual([
    "repositorySync",
    "repositoryQuiesce",
    "repositoryReconcile",
    "repositoryQuiescenceRenewal",
    "repositoryVerification",
    "repositoryLocalVerification",
    "repositoryAcceptance",
    "repositoryCleanup",
  ]);
  expect(f.syncWorkspace).toHaveBeenCalledWith({
    authorize: expect.any(Function),
    sessionId: session.sessionId,
    sessionKey: session.sessionKey,
    generation: session.generation,
    gitAuthor,
    source: {
      kind: "repository",
      url: f.repository.url,
      ref: "refs/tags/v1.2.3",
      branch: f.repository.branch,
      baseCommit: undefined,
      gitToken: token,
      runSetupScript: true,
    },
  });
  await closeOpenClawStateDatabaseByPathAsync(f.store.path);
  const accepted = await f.store.get(f.repository.workspaceId);
  expect(accepted).toMatchObject({ manifestHash: result.manifestRef });
  expect(accepted?.checkpointRef).toMatch(/^refs\/openclaw\/worker-results\//u);
  await withSessionRepositoryCheckpoint(
    { workspaceId: f.repository.workspaceId },
    async (snapshot) => {
      expect(snapshot.changedEntries.map((entry) => entry.path)).toEqual(["setup.txt"]);
      expect(await fs.readFile(path.join(snapshot.stagingRoot, "setup.txt"), "utf8")).toBe(
        "setup complete\n",
      );
    },
  );
  expect(
    await requireWorkspaceResultGit(f.store.artifactPath(f.repository.workspaceId), [
      "rev-parse",
      "--is-bare-repository",
    ]),
  ).toBe("true");
  expect(f.resume).toHaveBeenCalledOnce();
});

it("does not run setup when the repository did not request it", async () => {
  const f = await fixture(false);
  vi.mocked(prepareRepositoryGitHubIdentity).mockResolvedValue(
    createGitHubReadIdentity({
      token: undefined,
      selection: { source: "anonymous" },
      assertSelected: () => {},
      readToken: async () => undefined,
    }),
  );
  await f.start({ runSetupScript: true });
  expect(f.syncWorkspace.mock.calls[0]?.[0].source).toMatchObject({ runSetupScript: false });
  expect(f.syncWorkspace.mock.calls[0]?.[0].source).not.toHaveProperty("gitToken");
  await expect(fs.stat(path.join(f.remote, "setup.txt"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect((await f.store.get(f.repository.workspaceId))?.checkpointRef).toBeTruthy();
});

it("refuses requested setup without fresh authority instead of saving an incomplete initial state", async () => {
  const f = await fixture(true);
  await expect(f.start({ runSetupScript: undefined })).rejects.toThrow("administrator");
  expect(prepareRepositoryGitHubIdentity).not.toHaveBeenCalled();
  expect(f.syncWorkspace).not.toHaveBeenCalled();
  expect((await f.store.get(f.repository.workspaceId))?.checkpointRef).toBeNull();
});

it("captures the initial checkpoint normally when first-claim artifacts are missing", async () => {
  const f = await fixture();
  const synced = await f.start({
    preparedRepository: {
      initialCheckpoint: { environmentId: "older-reserve" },
      baseCommit: f.baseCommit,
      workspaceDir: f.remote,
      sourceManifestRef: f.base.manifestRef,
      preparedManifestRef: f.base.manifestRef,
    },
  });
  expect(f.reconcileWorkspace).toHaveBeenCalledOnce();
  expect((await f.store.get(f.repository.workspaceId))?.manifestHash).toBe(synced.manifestRef);
  expect(f.resume).toHaveBeenCalledOnce();
});

it.each([false, true])(
  "completes ordinary snapshot startup when artifacts are unavailable (saved then removed: %s)",
  async (savedThenRemoved) => {
    const f = await fixture(true, true);
    await fs.writeFile(path.join(f.remote, "setup.txt"), "snapshot setup\n");
    const completed = await captureWorkspaceManifest({ root: f.remote, baseCommit: f.baseCommit });
    const homeDir = path.join(path.dirname(f.remote), "home");
    const manifests = path.join(homeDir, ".openclaw-worker", "manifests");
    await fs.mkdir(manifests, { recursive: true, mode: 0o700 });
    for (const captured of [f.base, completed]) {
      await fs.writeFile(
        path.join(manifests, `${captured.manifestRef.slice(7)}.json`),
        serializeWorkerWorkspaceManifest(captured.manifest),
      );
    }
    await requireWorkspaceResultGit(f.remote, ["checkout", "--detach", f.baseCommit]);
    await requireWorkspaceResultGit(f.remote, ["remote", "add", "origin", f.repository.url]);
    const env = {
      ...state!.env,
      HOME: f.nodeHome,
      OPENCLAW_STATE_DIR: path.join(f.nodeHome, "state"),
    };
    nodeDatabasePath = resolveOpenClawStateSqlitePath(env);
    const runtime = new NodeWorkerWorkspaceRuntime({ env, ephemeral: true });
    const identity = {
      gatewayNamespace: "gateway-prepared",
      environmentId: "snapshot-fork",
      preparationKey: "a".repeat(64),
      cacheKey: "c".repeat(64),
    };
    let attached = false;
    const transfer = createNodeWorkspaceTransferService({
      temporaryRoot: path.join(f.nodeHome, "transfers"),
      getOwner: () => ({
        credential: attached
          ? { ownerEpoch: session.generation, sessionId: session.sessionId }
          : undefined,
        environment: {
          ownerEpoch: session.generation,
          provisionOperationId: "fork-preparation",
          attachedSessionIds: attached ? [session.sessionId] : [],
          destroyRequestedAtMs: null,
          state: attached ? "attached" : "provisioning",
        },
      }),
    });
    const server = await startNodeWorkspaceTransferTestServer(transfer);
    const preparedRepository = {
      baseCommit: f.baseCommit,
      workspaceDir: f.remote,
      sourceManifestRef: f.base.manifestRef,
      preparedManifestRef: completed.manifestRef,
      initialCheckpoint: {
        environmentId: identity.environmentId,
        snapshot: { providerId: "synthetic", snapshotId: "older-snapshot-without-artifacts" },
      },
    };
    if (!savedThenRemoved) {
      vi.spyOn(transfer, "prepareUpload").mockImplementationOnce(() => {
        throw new Error("snapshot artifact capture unavailable");
      });
    }
    try {
      const initialCheckpoint = await prepareRepositoryCheckpoint({
        ...preparedRepository,
        environmentId: identity.environmentId,
        snapshot: preparedRepository.initialCheckpoint.snapshot,
        ownerEpoch: session.generation,
        provisionOperationId: "fork-preparation",
        transfer,
        assertCurrent: f.assertCurrent,
        capture: (initialCheckpointCapture) =>
          runtime.prepare(
            {
              action: "register",
              ...identity,
              ...preparedRepository,
              homeDir,
              initialCheckpointCapture,
            },
            undefined,
            { url: server.gatewayUrl },
          ),
      });
      if (savedThenRemoved) {
        expect(initialCheckpoint).toBeDefined();
        // Simulate losing admitted artifact files without an owner cleanup receipt.
        await fs.rm(
          preparedRepositoryArtifactPath(
            identity.environmentId,
            preparedRepository,
            preparedRepository.initialCheckpoint.snapshot,
          ),
          { recursive: true },
        );
      } else {
        expect(initialCheckpoint).toBeUndefined();
      }
      attached = true;
      expect(
        await runtime.prepare({
          action: "bind",
          ...identity,
          ...session,
          ownerEpoch: session.generation,
        }),
      ).toMatchObject({ verifiedInitialState: true });
      const actions = createNodeWorkerWorkspaceActions({
        environmentId: identity.environmentId,
        ownerEpoch: session.generation,
        sessionId: session.sessionId,
        ownerSignal: new AbortController().signal,
        isOwnerCurrent: () => true,
        supportsNativeQuiescence: async () => true,
        supportsGitResults: async () => true,
        workspaceTransfer: transfer,
        runWorkspaceCommand: (command) =>
          runtime.exec(
            {
              ...identity,
              ...session,
              ...command,
              argv: [...command.argv],
            },
            command.signal,
            { url: server.gatewayUrl },
          ),
      });
      f.syncWorkspace.mockImplementation(actions.syncWorkspace);
      f.quiesceWorkspace.mockImplementation(actions.quiesceWorkspace);
      f.reconcileWorkspace.mockImplementation(actions.reconcileWorkspace);
      await f.start({ preparedRepository });
      expect(f.reconcileWorkspace).toHaveBeenCalledOnce();
      expect(await f.store.get(f.repository.workspaceId)).toMatchObject({
        manifestHash: completed.manifestRef,
        checkpointRef: expect.any(String),
      });
      await withSessionRepositoryPublicationCheckpoint(
        { workspaceId: f.repository.workspaceId },
        async (checkpoint) => {
          expect(checkpoint.publicationDigest).toMatch(/^sha256:/u);
        },
      );
      expect(
        await actions.runWorkspaceCommand({
          argv: [
            "node",
            "-e",
            "process.stdout.write(require('node:fs').readFileSync('setup.txt'))",
          ],
          transportRetry: "never",
        }),
      ).toMatchObject({ code: 0, stdout: "snapshot setup\n" });
    } finally {
      await runtime.quiescence.close();
      await server.close();
      await transfer.closeAll();
    }
  },
);

it.each(["reserve", "snapshot"] as const)(
  "adopts completed $0 setup, restores accepted repository edits, and retains the bound workspace on restart",
  async (kind) => {
    const f = await fixture(true, true);
    await fs.writeFile(path.join(f.remote, "setup.txt"), "already prepared\n");
    // Installed-package layout and ignored setup output, absent from the pristine receipt.
    const dependency = path.join(
      f.remote,
      "node_modules",
      ".pnpm",
      "tool@1",
      "node_modules",
      "tool",
    );
    await fs.mkdir(dependency, { recursive: true });
    await fs.writeFile(path.join(dependency, "cli.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
    await fs.mkdir(path.join(f.remote, "node_modules", ".bin"));
    await fs.mkdir(path.join(f.remote, "dist", "empty"), { recursive: true });
    await fs.writeFile(path.join(f.remote, "dist", "index.js"), "generated\n");
    await fs.mkdir(path.join(f.remote, ".artifacts", "setup", "empty"), { recursive: true });
    await fs.writeFile(path.join(f.remote, ".artifacts", "setup", "report.html"), "setup report\n");
    if (process.platform !== "win32") {
      await fs.symlink(
        ".pnpm/tool@1/node_modules/tool",
        path.join(f.remote, "node_modules", "tool"),
      );
      await fs.symlink("../tool/cli.js", path.join(f.remote, "node_modules", ".bin", "tool"));
      await fs.symlink("missing", path.join(f.remote, ".artifacts", "setup", "broken"));
    }
    const homeDir = path.join(path.dirname(f.remote), "home");
    const manifests = path.join(homeDir, ".openclaw-worker", "manifests");
    await fs.mkdir(manifests, { recursive: true, mode: 0o700 });
    await fs.chmod(manifests, 0o700);
    await fs.writeFile(
      path.join(manifests, `${f.base.manifestRef.slice(7)}.json`),
      serializeWorkerWorkspaceManifest(f.base.manifest),
    );
    const manifestRef = await captureManifest({
      mode: "eligible",
      workspaceDir: f.remote,
      manifestHome: homeDir,
      baseCommit: f.baseCommit,
      referenceManifestRef: f.base.manifestRef,
    });
    const completed = { manifestRef, ...(await readWorkspaceManifest(homeDir, manifestRef)) };
    await requireWorkspaceResultGit(f.remote, ["checkout", "--detach", f.baseCommit]);
    await requireWorkspaceResultGit(f.remote, ["remote", "add", "origin", f.repository.url]);
    const env = {
      ...state!.env,
      HOME: f.nodeHome,
      OPENCLAW_STATE_DIR: path.join(f.nodeHome, "state"),
    };
    nodeDatabasePath = resolveOpenClawStateSqlitePath(env);
    let runtime = new NodeWorkerWorkspaceRuntime({ env, ephemeral: true });
    const identity = {
      gatewayNamespace: "gateway-prepared",
      environmentId: "repository-environment",
      preparationKey: "a".repeat(64),
      cacheKey: "c".repeat(64),
    };
    const registration = {
      action: "register" as const,
      ...identity,
      workspaceDir: f.remote,
      homeDir,
      sourceManifestRef: f.base.manifestRef,
      preparedManifestRef: completed.manifestRef,
    };
    let attached = false;
    const workspaceTransfer = createNodeWorkspaceTransferService({
      temporaryRoot: path.join(f.nodeHome, "transfers"),
      getOwner: () => ({
        credential: attached
          ? { ownerEpoch: session.generation, sessionId: session.sessionId }
          : undefined,
        environment: {
          ownerEpoch: session.generation,
          provisionOperationId: "preparation",
          attachedSessionIds: attached ? [session.sessionId] : [],
          destroyRequestedAtMs: null,
          state: attached ? "attached" : "provisioning",
        },
      }),
    });
    const server = await startNodeWorkspaceTransferTestServer(workspaceTransfer);
    const snapshot =
      kind === "snapshot" ? { providerId: "synthetic", snapshotId: "fixed-capture" } : undefined;
    const captureEnvironmentId = snapshot ? "snapshot-source" : identity.environmentId;
    const initialCheckpointRef = await prepareRepositoryCheckpoint({
      snapshot,
      environmentId: captureEnvironmentId,
      ownerEpoch: session.generation,
      provisionOperationId: "preparation",
      baseCommit: f.baseCommit,
      sourceManifestRef: f.base.manifestRef,
      preparedManifestRef: completed.manifestRef,
      transfer: workspaceTransfer,
      assertCurrent: () => {},
      capture: (initialCheckpointCapture) =>
        runtime.prepare(
          { ...registration, environmentId: captureEnvironmentId, initialCheckpointCapture },
          undefined,
          {
            url: server.gatewayUrl,
          },
        ),
    });
    if (snapshot) {
      await runtime.quiescence.close();
      await closeOpenClawStateDatabaseByPathAsync(nodeDatabasePath!);
      env.OPENCLAW_STATE_DIR = path.join(f.nodeHome, "fork-state");
      nodeDatabasePath = resolveOpenClawStateSqlitePath(env);
      runtime = new NodeWorkerWorkspaceRuntime({ env, ephemeral: true });
      await runtime.prepare(registration);
      await fs.rm(preparedRepositoryArtifactPath(captureEnvironmentId), {
        recursive: true,
        force: true,
      });
    }
    attached = true;
    const bound = await runtime.prepare({
      action: "bind",
      ...identity,
      sessionId: session.sessionId,
      sessionKey: session.sessionKey,
      ownerEpoch: session.generation,
    });
    expect(bound.verifiedInitialState).toBe(true);
    const execute: Parameters<typeof createNodeWorkerWorkspaceActions>[0]["runWorkspaceCommand"] = (
      command,
    ) =>
      runtime.exec(
        {
          ...identity,
          sessionId: session.sessionId,
          sessionKey: command.sessionKey,
          generation: session.generation,
          argv: [...command.argv],
          input: command.input,
          timeoutMs: command.timeoutMs,
          resetWorkspace: command.resetWorkspace,
          seed: command.seed,
          transfer: command.transfer,
        },
        undefined,
        { url: server.gatewayUrl },
      );
    const actionOptions = {
      environmentId: identity.environmentId,
      ownerEpoch: session.generation,
      sessionId: session.sessionId,
      ownerSignal: new AbortController().signal,
      isOwnerCurrent: () => true,
      workspaceTransfer,
      runWorkspaceCommand: execute,
    };
    const actions = createNodeWorkerWorkspaceActions(actionOptions);
    f.syncWorkspace.mockImplementation(actions.syncWorkspace);
    const preparedRepository = {
      initialCheckpoint: {
        environmentId: identity.environmentId,
        ...(snapshot ? { snapshot } : {}),
      },
      baseCommit: f.baseCommit,
      workspaceDir: f.remote,
      sourceManifestRef: f.base.manifestRef,
      preparedManifestRef: completed.manifestRef,
    };
    try {
      // A cancelled binding can create the branch before switching HEAD.
      await requireWorkspaceResultGit(f.remote, ["branch", f.repository.branch, f.baseCommit]);
      const manifestReads = vi.spyOn(workspaceResults, "readStagedWorkerWorkspaceResult");
      f.syncWorkspace.mockImplementationOnce(async (request) => {
        const synced = await actions.syncWorkspace(request);
        expect((await f.store.get(f.repository.workspaceId))?.checkpointRef).toBeNull();
        return synced;
      });
      const initial = await f.start({ preparedRepository });
      // The preparation owner has already admitted this exact immutable pair.
      expect(manifestReads).not.toHaveBeenCalled();
      manifestReads.mockRestore();
      expect(initial.manifestRef).toBe(completed.manifestRef);
      expect(await requireWorkspaceResultGit(f.remote, ["config", "--local", "user.name"])).toBe(
        gitAuthor.name,
      );
      expect(await requireWorkspaceResultGit(f.remote, ["config", "--local", "user.email"])).toBe(
        gitAuthor.email,
      );
      expect(f.reconcileWorkspace).not.toHaveBeenCalled();
      const initialCheckpoint = (await f.store.get(f.repository.workspaceId))!;
      expect(initialCheckpoint.checkpointRef).toBe(initialCheckpointRef);
      await withSessionRepositoryCheckpoint(
        { workspaceId: f.repository.workspaceId },
        async (checkpoint) => {
          expect(checkpoint.changedEntries.map((entry) => entry.path)).toEqual(["setup.txt"]);
          expect(await fs.readFile(path.join(checkpoint.stagingRoot, "setup.txt"), "utf8")).toBe(
            "already prepared\n",
          );
        },
      );
      if (snapshot) {
        // A restored pair has no process receipt. Interleave its first read with
        // the original pair, then prove that only the restored pair is admitted.
        const restoredSnapshot = { ...snapshot, snapshotId: "restored-artifact-pair" };
        const restoredIdentity = {
          ...preparedRepository,
          environmentId: identity.environmentId,
          snapshot: restoredSnapshot,
        };
        const originalRoot = preparedRepositoryArtifactPath(
          identity.environmentId,
          preparedRepository,
          snapshot,
        );
        const restoredRoot = preparedRepositoryArtifactPath(
          identity.environmentId,
          preparedRepository,
          restoredSnapshot,
        );
        await fs.mkdir(path.dirname(restoredRoot), { recursive: true });
        await fs.cp(originalRoot, restoredRoot, { recursive: true });
        const restoredReads = vi.spyOn(workspaceResults, "readStagedWorkerWorkspaceResult");
        expect((await readPreparedRepositoryCheckpoint(restoredIdentity))?.root).toBe(restoredRoot);
        expect(
          (await readPreparedRepositoryCheckpoint({ ...restoredIdentity, snapshot }))?.root,
        ).toBe(originalRoot);
        expect((await readPreparedRepositoryCheckpoint(restoredIdentity))?.objects.size).toBe(2);
        expect(restoredReads).toHaveBeenCalledOnce();
        restoredReads.mockRestore();
        const { collectPreparedRepositorySnapshots } =
          await import("./prepared-repository-checkpoint.js");
        await collectPreparedRepositorySnapshots(
          snapshot.providerId,
          async () => [snapshot.snapshotId],
          () => {},
        );
        await fs.stat(preparedRepositoryArtifactPath("", undefined, snapshot));
        expect(await readPreparedRepositoryCheckpoint(restoredIdentity)).toBeUndefined();
        await collectPreparedRepositorySnapshots(
          snapshot.providerId,
          async () => [],
          () => {},
        );
        await expect(
          fs.stat(preparedRepositoryArtifactPath("", undefined, snapshot)),
        ).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        await removePreparedRepositoryArtifacts(identity.environmentId);
      }
      expect(
        await readPreparedRepositoryCheckpoint({
          ...preparedRepository,
          environmentId: identity.environmentId,
          snapshot,
        }),
      ).toBeUndefined();
      await withSessionRepositoryPublicationCheckpoint(
        { workspaceId: f.repository.workspaceId },
        async (checkpoint) => {
          expect(checkpoint.publicationDigest).toMatch(/^sha256:/u);
        },
      );
      await workspaceTransfer.prepareRepository({
        environmentId: identity.environmentId,
        ownerEpoch: session.generation,
        sessionId: session.sessionId,
        baseCommit: f.baseCommit,
        baseManifestRef: f.base.manifestRef,
        isAuthorized: () => true,
      });
      const uploadToken = workspaceTransfer.prepareUpload(
        identity.environmentId,
        f.base.manifestRef,
      );
      await runtime.exec(
        {
          ...identity,
          sessionId: session.sessionId,
          sessionKey: session.sessionKey,
          generation: session.generation,
          argv: ["openclaw-internal-workspace-transfer"],
          transfer: {
            direction: "upload",
            token: uploadToken,
            baseManifestRef: f.base.manifestRef,
            referenceManifestRef: completed.manifestRef,
          },
        },
        undefined,
        { url: server.gatewayUrl },
      );
      const uploaded = workspaceTransfer.takeUpload(identity.environmentId, f.base.manifestRef);
      try {
        expect(uploaded.current.entries.map((entry) => entry.path)).toContain(
          ".artifacts/setup/report.html",
        );
        expect(uploaded.current.entries.map((entry) => entry.path)).not.toContain("dist/index.js");
      } finally {
        await removeNodeWorkspaceUpload(uploaded);
        await workspaceTransfer.close(identity.environmentId);
      }
      await fs.writeFile(path.join(f.remote, "tracked.txt"), "accepted session edit\n");
      const edited = await captureWorkspaceManifest({ root: f.remote, baseCommit: f.baseCommit });
      const checkpoint = await stageSessionRepositoryCheckpoint({
        workspaceId: f.repository.workspaceId,
        expectedRevision: initialCheckpoint.revision,
        assertCurrent: () => {},
        stagingRoot: f.remote,
        baseManifestRaw: serializeWorkerWorkspaceManifest(f.base.manifest),
        currentManifestRaw: serializeWorkerWorkspaceManifest(edited.manifest),
        baseManifestRef: f.base.manifestRef,
        currentManifestRef: edited.manifestRef,
      });
      await checkpoint.publish();
      const accepted = (await f.store.get(f.repository.workspaceId))!;
      await fs.writeFile(path.join(f.remote, "tracked.txt"), "unaccepted replacement bytes\n");
      const restored = await f.start({ repository: accepted, preparedRepository });
      expect(restored.manifestRef).toBe(edited.manifestRef);
      expect(await fs.readFile(path.join(f.remote, "tracked.txt"), "utf8")).toBe(
        "accepted session edit\n",
      );
      expect(await f.store.get(f.repository.workspaceId)).toEqual(accepted);

      await fs.writeFile(path.join(f.remote, "unsaved.txt"), "keep across restart\n");
      await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath(env));
      runtime = new NodeWorkerWorkspaceRuntime({ env, ephemeral: true });
      const restarted = createNodeWorkerWorkspaceActions({
        ...actionOptions,
        restoredWorkspace: {
          source: {
            kind: "repository",
            baseCommit: f.baseCommit,
            baseManifestRef: f.base.manifestRef,
          },
          manifestRef: restored.manifestRef,
          remoteWorkspaceDir: f.remote,
          sessionKey: session.sessionKey,
        },
      });
      await restarted.validateRestoredWorkspace();
      const result = await restarted.runWorkspaceCommand({
        argv: [
          "node",
          "-e",
          "process.stdout.write(require('node:fs').readFileSync('unsaved.txt'))",
        ],
        transportRetry: "never",
      });
      expect(result).toMatchObject({ code: 0, stdout: "keep across restart\n" });
      expect(await requireWorkspaceResultGit(f.remote, ["symbolic-ref", "--short", "HEAD"])).toBe(
        f.repository.branch,
      );
    } finally {
      await server.close();
      await workspaceTransfer.closeAll();
      await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath(env));
    }
    expect(f.syncWorkspace.mock.calls[0]?.[0].source).toMatchObject({
      prepared: preparedRepository,
      baseCommit: f.baseCommit,
      runSetupScript: false,
    });
    for (const [request] of f.syncWorkspace.mock.calls) {
      expect(request.source).not.toHaveProperty("gitToken");
    }
    expect(prepareRepositoryGitHubIdentity).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(f.remote, "setup.txt"), "utf8")).toBe("already prepared\n");
    expect(await f.store.get(f.repository.workspaceId)).toMatchObject({
      baseCommit: f.baseCommit,
      baseManifestHash: f.base.manifestRef,
    });
    expect((await f.store.get(f.repository.workspaceId))?.checkpointRef).toBeTruthy();
  },
);

it.each(["commit", "source manifest"] as const)(
  "rejects a prepared %s different from the accepted session before acquiring credentials",
  async (change) => {
    const f = await fixture();
    await f.start();
    vi.mocked(prepareRepositoryGitHubIdentity).mockClear();
    f.syncWorkspace.mockClear();
    await expect(
      f.start({
        repository: (await f.store.get(f.repository.workspaceId))!,
        preparedRepository: {
          baseCommit: change === "commit" ? "f".repeat(40) : f.baseCommit,
          workspaceDir: f.remote,
          sourceManifestRef:
            change === "source manifest" ? `sha256:${"f".repeat(64)}` : f.base.manifestRef,
          preparedManifestRef: f.base.manifestRef,
        },
      }),
    ).rejects.toThrow(change === "commit" ? "pinned session commit" : "pinned source manifest");
    expect(prepareRepositoryGitHubIdentity).not.toHaveBeenCalled();
    expect(f.syncWorkspace).not.toHaveBeenCalled();
  },
);

it("does not accept a prepared source when sync changes its attested remoteWorkspaceDir", async () => {
  const f = await fixture();
  f.syncWorkspace.mockResolvedValueOnce({
    mode: "repository",
    baseCommit: f.baseCommit,
    baseManifestRef: f.base.manifestRef,
    remoteWorkspaceDir: "different",
    manifestRef: f.base.manifestRef,
  });
  await expect(
    f.start({
      preparedRepository: {
        baseCommit: f.baseCommit,
        workspaceDir: f.remote,
        sourceManifestRef: f.base.manifestRef,
        preparedManifestRef: f.base.manifestRef,
      },
    }),
  ).rejects.toThrow("attested prepared workspace");
  expect(await f.store.get(f.repository.workspaceId)).toEqual(f.repository);
  expect(f.reconcileWorkspace).not.toHaveBeenCalled();
});

it.each(["identity", "sync", "verification"] as const)(
  "cannot accept startup state after authority closes during %s",
  async (phase) => {
    const f = await fixture();
    if (phase === "identity") {
      vi.mocked(prepareRepositoryGitHubIdentity).mockImplementationOnce(async () => {
        f.closeAuthority();
        return createGitHubReadIdentity({
          token: undefined,
          selection: { source: "anonymous" },
          assertSelected: f.assertCurrent,
          readToken: async () => undefined,
        });
      });
    } else if (phase === "sync") {
      const sync = f.syncWorkspace.getMockImplementation()!;
      f.syncWorkspace.mockImplementationOnce(async (request) => {
        const result = await sync(request);
        f.closeAuthority();
        return result;
      });
    } else {
      f.verifyStable.mockImplementationOnce(async () => {
        f.closeAuthority();
      });
    }
    await expect(f.start()).rejects.toThrow("placement authority closed");
    expect((await f.store.get(f.repository.workspaceId))?.checkpointRef).toBeNull();
    if (phase === "identity") {
      expect(f.syncWorkspace).not.toHaveBeenCalled();
    }
    if (phase === "verification") {
      expect(f.resume).toHaveBeenCalledOnce();
    }
  },
);

it.each(["base manifest", "accepted manifest"] as const)(
  "requires exact pinned state and preserves checkpoint ownership: %s",
  async (change) => {
    const f = await fixture(true);
    const initial = await f.start({ runSetupScript: true });
    const accepted = (await f.store.get(f.repository.workspaceId))!;
    f.quiesceWorkspace.mockClear();
    f.reconcileWorkspace.mockClear();
    const restored: WorkerWorkspaceSyncResult = {
      ...initial,
      ...(change === "base manifest" ? { baseManifestRef: `sha256:${"f".repeat(64)}` } : {}),
      ...(change === "accepted manifest" ? { manifestRef: `sha256:${"f".repeat(64)}` } : {}),
    };
    f.syncWorkspace.mockImplementationOnce(async (request) => {
      expect(request.source).toMatchObject({
        kind: "repository",
        ref: "refs/tags/v1.2.3",
        baseCommit: f.baseCommit,
        branch: accepted.branch,
        runSetupScript: false,
      });
      if (request.source.kind !== "repository" || !request.source.checkpoint) {
        throw new Error("Accepted checkpoint was not sent to the replacement worker");
      }
      expect(
        await fs.readFile(path.join(request.source.checkpoint.stagingRoot, "setup.txt"), "utf8"),
      ).toBe("setup complete\n");
      return restored;
    });
    const pending = f.start({ repository: accepted, runSetupScript: true });
    await expect(pending).rejects.toThrow(
      change === "accepted manifest" ? "accepted checkpoint" : "pinned source baseline",
    );
    expect(await f.store.get(accepted.workspaceId)).toEqual(accepted);
    expect(f.quiesceWorkspace).not.toHaveBeenCalled();
    expect(f.reconcileWorkspace).not.toHaveBeenCalled();
  },
);
