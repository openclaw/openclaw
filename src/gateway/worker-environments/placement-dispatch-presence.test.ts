import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { requireGit } from "../../agents/worktrees/git.js";
import type { WorkerProvider } from "../../plugins/types.js";
import { getSessionRepositoryWorkspaceStore } from "../../state/session-repository-workspaces.js";
import { sessionLog } from "../session-log.js";
import { createNodeWorkerWorkspaceActions } from "./node-worker-workspace-actions.js";
import { FEATURES, preparedHarness } from "./placement-dispatch-prepared.test-support.js";
import { REQUEST } from "./placement-dispatch-test-fixtures.js";
import type { PreparedPoolPresenceDemand } from "./prepared-pool-presence.types.js";
import { createWorkerProviderIntent } from "./provider-intent.js";
import { nodeArtifacts } from "./provider-lifecycle.test-support.js";
import { prepareWorkerProviderProject } from "./provider-project-preparation.js";
import {
  fixture as gitFixture,
  TOKEN,
  URL as REPOSITORY_URL,
} from "./repository-git-pack.test-support.js";
import { createRepositoryNodeFixture } from "./repository-policy-node.test-support.js";
import * as support from "./service.test-support.js";
import { stageSessionRepositoryCheckpoint } from "./session-repository-checkpoints.js";
import { WorkerTunnelOwnerDisconnectedError } from "./tunnel-contract.js";
import { createWorkerPlacementRedispatch } from "./worker-placement-redispatch.js";
import { captureWorkspaceManifest } from "./workspace-manifest-worker.js";
import { serializeWorkerWorkspaceManifest } from "./workspace-manifest.js";

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  getRuntimeConfig: () => ({
    gateway: { nodes: { commands: { allow: ["codex.exec-server.stdio.v1"] } } },
  }),
}));
vi.mock("../../agents/github-tool-identity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/github-tool-identity.js")>()),
  prepareGitHubReadIdentity: async ({ assertActive }: { assertActive: () => void }) => ({
    token: TOKEN,
    selection: { source: "system-detected", accountId: 123 },
    assertSelected: assertActive,
    revalidate: async () => assertActive(),
  }),
}));
afterEach(() => vi.unstubAllGlobals());
support.setupWorkerEnvironmentServiceSuite((config) => {
  config.agents = { entries: { main: {} } };
});

const scenarios = [
  "presence",
  "continuation",
  "unavailable reserve",
  "setup skipped",
  "stale original",
];
it.each(scenarios)("selects prepared capacity after %s", async (scenario) => {
  const git = await gitFixture();
  const source = path.join(git.root, "source");
  let head = git.baseCommit;
  const nativeFetch = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname !== "api.github.com") {
        return nativeFetch(input, init);
      }
      const pathname = url.pathname;
      const metadata = {
        node_id: git.project.source.repositoryId,
        clone_url: REPOSITORY_URL,
        private: true,
        default_branch: "main",
      };
      const selected =
        pathname === "/graphql"
          ? JSON.parse(typeof init?.body === "string" ? init.body : "{}").variables.commit
          : pathname.includes("/commits/")
            ? pathname.split("/").at(-1)
            : head;
      const commit = selected === "main" ? head : selected;
      if (pathname.includes("/git/trees/")) {
        const tree = pathname.split("/").at(-1)!;
        const entries = (await requireGit(source, ["ls-tree", tree]))
          .split("\n")
          .filter(Boolean)
          .map((entry) => {
            const [mode, type, sha, file] = entry.split(/[\s\t]+/u);
            return { mode, type, sha, path: file };
          });
        return Response.json({ sha: tree, truncated: false, tree: entries });
      }
      if (pathname.includes("/git/blobs/")) {
        const sha = pathname.split("/").at(-1)!;
        const content = await requireGit(source, ["cat-file", "blob", sha]);
        return Response.json({
          sha,
          encoding: "base64",
          size: Buffer.byteLength(content),
          content: Buffer.from(content).toString("base64"),
        });
      }
      if (pathname.includes("/commits/") || pathname === "/graphql") {
        const tree = { sha: await requireGit(source, ["rev-parse", `${commit}^{tree}`]) };
        return Response.json(
          pathname === "/graphql"
            ? {
                data: {
                  node: {
                    ...metadata,
                    __typename: "Repository",
                    object: { __typename: "Commit", sha: commit, tree },
                  },
                },
              }
            : { sha: commit, tree, commit: { tree } },
        );
      }
      return Response.json(metadata);
    }),
  );
  const artifacts = () => ({
    ...nodeArtifacts(),
    artifacts: { ...nodeArtifacts().artifacts, protocolFeatures: FEATURES },
  });
  let refreshedWorkspace: { homeDir: string; sourceManifestRef: string } | undefined;
  const refresh = vi.fn<NonNullable<WorkerProvider["refreshPreparedProject"]>>(
    async (_lease, project) => {
      refreshedWorkspace = (await project.prepare(git.transport)).preparedWorkspace;
    },
  );
  const provision = vi.fn<WorkerProvider["provision"]>(async () => {
    throw new Error("Unexpected foreground allocation");
  });
  const provider = support.createProvider({
    requiresNodeEnrollment: true,
    supportedExecutionModes: ["remote-exec"],
    supportsProjectPreparation: () => true,
    resolvePreparationTarget: () => ({
      machineClass: "standard",
      platform: "linux",
      arch: "x64",
    }),
    resolvePreparedIdleTimeoutMs: () => 3_600_000,
    refreshPreparedProject: refresh,
    provision,
  });
  const intents = createWorkerProviderIntent({
    store: support.testState.store,
    getConfig: () => support.testState.config,
    projectNamespace: "gateway",
    providerFor: () => provider,
    prepareNodeArtifacts: async () => artifacts(),
    resumeProvision: async (record) => record,
    isStopping: () => false,
    withLock: async (_id, task) => task(),
  });
  const initial = await intents.prepareIntent("development", {
    repository: { agentId: "main", url: REPOSITORY_URL, ref: "main" },
    executionMode: "remote-exec",
    setupAuthorized: true,
  });
  const admitted = initial.profileSnapshot.project!;
  if (!("source" in admitted)) {
    throw new Error("Expected repository admission");
  }
  const { preparation, ...project } = admitted;
  expect(preparation?.setupRecipe).toBeDefined();
  const operation = await prepareWorkerProviderProject({
    project,
    namespace: "gateway",
    preparation,
    record: { createdAtMs: support.testState.nowMs, preparation: null },
    getConfig: () => support.testState.config,
    requireCurrent: () => {},
    repositorySource: intents.getPreparedRepositorySource("development", initial),
  });
  const preparedA = (await operation.project.prepare(git.transport)).preparedWorkspace!;
  operation.close();
  const { runtime, workspaceTransfer, gatewayUrl } = await createRepositoryNodeFixture({
    nodeHome: git.home,
    store: support.testState.store,
  });
  onTestFinished(async () => {
    await runtime.quiescence.close();
    await runtime.processes.close();
  });
  const repositories = getSessionRepositoryWorkspaceStore();
  const created = await repositories.create({
    agentId: REQUEST.agentId,
    sessionKey: REQUEST.sessionKey,
    url: REPOSITORY_URL,
    requestedRef: "main",
    runSetupScript: true,
    assertCurrent: () => {},
  });
  let pinned = await repositories.bindBase({
    workspaceId: created.workspaceId,
    expectedRevision: created.revision,
    baseCommit: git.later,
    assertCurrent: () => {},
  });
  let demand: PreparedPoolPresenceDemand | undefined = {
    revision: 1,
    profileId: "development",
    requestedRef: "main",
    preparationKey: preparation!.key,
    project,
    lastPresentAtMs: support.testState.nowMs,
    retireAtMs: null,
  };
  const repository = { ...pinned, baseCommit: git.later };
  const warn = vi.fn();
  const f = await preparedHarness({
    executionMode: "remote-exec",
    intent: initial,
    repository,
    project,
    preparation,
    provider,
    serviceOptions: {
      projectNamespace: "gateway",
      prepareNodeArtifacts: async () => artifacts(),
      logger: { warn },
      resolveHumanPresenceDemand: () => ({
        profileId: "development",
        executionMode: "remote-exec",
        repository: { agentId: "main", url: REPOSITORY_URL, ref: "main" },
      }),
      presenceDemandStore: {
        read: async () => demand,
        write: async (value, assertCurrent) => {
          assertCurrent();
          demand = value ?? undefined;
          return demand;
        },
      },
      registerPreparedWorkspace: async ({ record, workspace, assertCurrent }) => {
        assertCurrent();
        await runtime.prepare({
          action: "register",
          gatewayNamespace: "gateway",
          environmentId: record.environmentId,
          ...workspace,
        });
      },
      bindPreparedWorkspace: async ({ assertCurrent, signal, ...binding }) => {
        assertCurrent();
        return runtime.prepare({ action: "bind", gatewayNamespace: "gateway", ...binding }, signal);
      },
    },
  });
  await runtime.prepare({
    action: "register",
    gatewayNamespace: "gateway",
    environmentId: f.ready.environmentId,
    ...preparedA,
  });
  await f.workerService.setHumanPresence(true);
  await f.workerService.setHumanPresence(false);
  head = git.later;
  support.testState.nowMs += 1;
  await f.workerService.setHumanPresence(true);
  expect(f.store.get(f.ready.environmentId)).toMatchObject({
    state: "ready",
    profileSnapshot: { project: { baseCommit: git.later } },
  });
  expect(refresh).toHaveBeenCalledOnce();
  expect(await fs.readFile(path.join(preparedA.workspaceDir, "input.txt"), "utf8")).toBe(
    "later private content\n",
  );
  f.harness.environments.refreshPreparedEnvironment = f.workerService.refreshPreparedEnvironment;
  vi.mocked(f.harness.environments.getPreparedCandidates).mockImplementation(
    f.workerService.getPreparedCandidates,
  );
  vi.mocked(f.harness.environments.bindPreparedWorkspace).mockImplementation(
    f.workerService.bindPreparedWorkspace,
  );
  vi.mocked(f.harness.environments.prepareProjectIntent).mockImplementation(
    f.workerService.prepareProjectIntent,
  );
  const startTunnel = vi.mocked(f.harness.environments.startTunnel);
  const ordinaryTunnel = startTunnel.getMockImplementation()!;
  startTunnel.mockImplementation(async (request) => {
    const tunnel = await ordinaryTunnel(request);
    const actions = createNodeWorkerWorkspaceActions({
      environmentId: request.environmentId,
      ownerEpoch: request.ownerEpoch,
      sessionId: f.request.sessionId,
      ownerSignal: new AbortController().signal,
      isOwnerCurrent: () => true,
      supportsNativeQuiescence: async () => true,
      supportsGitResults: async () => true,
      workspaceTransfer,
      runWorkspaceCommand: (command) =>
        runtime.exec(
          {
            gatewayNamespace: "gateway",
            environmentId: request.environmentId,
            sessionId: f.request.sessionId,
            sessionKey: command.sessionKey,
            generation: request.ownerEpoch,
            argv: [...command.argv],
            input: command.input,
            timeoutMs: command.timeoutMs,
            resetWorkspace: command.resetWorkspace,
            seed: command.seed,
            transfer: command.transfer,
            quiescence: command.quiescence,
          },
          command.signal,
          { url: gatewayUrl },
        ),
    });
    return {
      ...tunnel,
      syncWorkspace: actions.syncWorkspace,
      quiesceWorkspace: actions.quiesceWorkspace,
      reconcileWorkspace: actions.reconcileWorkspace,
    };
  });
  const info = vi.spyOn(sessionLog, "info").mockImplementation(() => {});
  let active;
  if (scenario !== "presence") {
    const dependency = path.join(preparedA.workspaceDir, "node_modules", "fixture", "index.js");
    await fs.mkdir(path.dirname(dependency), { recursive: true });
    await fs.writeFile(dependency, "module.exports = 42;\n");
    if (!refreshedWorkspace) {
      throw new Error("Presence did not refresh the prepared workspace");
    }
    const baseline = refreshedWorkspace;
    const baseManifestRaw = await fs.readFile(
      path.join(
        baseline.homeDir,
        ".openclaw-worker",
        "manifests",
        `${baseline.sourceManifestRef.slice(7)}.json`,
      ),
      "utf8",
    );
    pinned = await repositories.bindBase({
      workspaceId: pinned.workspaceId,
      expectedRevision: pinned.revision,
      baseCommit: git.later,
      baseManifestHash: baseline.sourceManifestRef,
      assertCurrent: () => {},
    });
    await fs.writeFile(
      path.join(preparedA.workspaceDir, "session.txt"),
      "accepted session change\n",
    );
    const current = await captureWorkspaceManifest({
      root: preparedA.workspaceDir,
      baseCommit: git.later,
    });
    const staged = await stageSessionRepositoryCheckpoint({
      workspaceId: pinned.workspaceId,
      expectedRevision: pinned.revision,
      stagingRoot: preparedA.workspaceDir,
      baseManifestRaw,
      currentManifestRaw: serializeWorkerWorkspaceManifest(current.manifest),
      baseManifestRef: baseline.sourceManifestRef,
      currentManifestRef: current.manifestRef,
      assertCurrent: () => {},
    });
    try {
      await staged.publish();
    } finally {
      await staged.discard();
    }
    Object.assign(repository, await repositories.get(pinned.workspaceId));
    await fs.rm(path.join(preparedA.workspaceDir, "session.txt"));
    const oldId = f.harness.ready.environmentId;
    const originalIntent = await f.workerService.prepareProjectIntent(f.request.profileId, {
      repository: {
        agentId: "main",
        url: REPOSITORY_URL,
        baseCommit: scenario === "stale original" ? git.baseCommit : git.later,
      },
      executionMode: "remote-exec",
      setupAuthorized: true,
      runSetupScript: scenario !== "setup skipped",
    });
    await f.store.createIntent({
      environmentId: oldId,
      profileId: f.request.profileId,
      providerId: "fake",
      profileSnapshot: originalIntent.profileSnapshot,
      provisionOperationId: `provision:${oldId}`,
    });
    await f.store.transition({ environmentId: oldId, from: "requested", to: "provisioning" });
    await f.store.transition({
      environmentId: oldId,
      from: "provisioning",
      to: "ready",
      patch: {
        ...support.readyPatch(oldId),
        leaseId: "lost-lease",
        nodeDeviceId: "lost-node",
        sharedHost: false,
      },
    });
    await f.harness.environments.attachSession({
      environmentId: oldId,
      ownerEpoch: 1,
      sessionId: f.request.sessionId,
    });
    await f.harness.placements.seedActive(f.harness.attached.ownerEpoch);
    startTunnel.mockRejectedValueOnce(new WorkerTunnelOwnerDisconnectedError());
    vi.mocked(f.harness.environments.recoverDisconnectedNode).mockImplementation(async () => {
      f.harness.markEnvironmentFailed();
      return "retired";
    });
    await expect(f.harness.service.reclaim(f.request)).rejects.toThrow("lease was retired");
    const lost = (await f.placements.getAsync(f.request.sessionId))!;
    expect(lost).toMatchObject({ state: "failed", turnClaim: null });
    if (lost.state !== "failed") {
      throw new Error("Lost worker placement did not fail");
    }
    const redispatch = createWorkerPlacementRedispatch({
      placements: f.placements,
      dispatch: f.harness.service.dispatch,
    });
    if (scenario === "unavailable reserve") {
      f.setHostingAvailable(false);
    }
    const fallback = new Error("Continuation allocated instead of adopting READY reserve");
    vi.mocked(f.harness.environments.createWithRequest).mockImplementationOnce(async (input) => {
      expect(input.admittedIntent?.profileSnapshot.project?.preparation).toBeUndefined();
      expect(input.runSetupScript).toBeUndefined();
      throw fallback;
    });
    const continueSession = () =>
      redispatch(lost, {
        assertCurrent: () => {},
        readNativeCredential: async () => TOKEN,
      });
    if (scenario !== "continuation") {
      await expect(continueSession()).rejects.toBe(fallback);
      expect(f.harness.environments.createWithRequest).toHaveBeenCalledOnce();
      expect(f.store.get(f.ready.environmentId)?.preparation?.consumedAtMs).toBeNull();
      return;
    }
    try {
      active = await continueSession();
    } finally {
      console.info("continuation work", {
        foregroundAllocations: vi.mocked(f.harness.environments.createWithRequest).mock.calls
          .length,
      });
    }
    expect(await fs.readFile(path.join(preparedA.workspaceDir, "session.txt"), "utf8")).toBe(
      "accepted session change\n",
    );
    expect(await fs.readFile(dependency, "utf8")).toBe("module.exports = 42;\n");
    expect(await fs.readFile(path.join(preparedA.workspaceDir, "build", "result"), "utf8")).toBe(
      "later private content\n",
    );
    expect(active.workspaceBaseManifestRef).toBe(current.manifestRef);
    expect(f.harness.environments.createWithRequest).not.toHaveBeenCalled();
  } else {
    active = await f.harness.service.dispatch({ ...f.request, runSetupScript: true });
  }
  expect(active).toMatchObject({ state: "active", environmentId: f.ready.environmentId });
  expect(info).toHaveBeenCalledWith("Prepared worker adopted", {
    mode: "exact",
    elapsedMs: expect.any(Number),
  });
  expect(refresh).toHaveBeenCalledOnce();
  expect(provision).not.toHaveBeenCalled();
  expect(f.store.get(f.ready.environmentId)).toMatchObject({
    state: "attached",
    attachedSessionIds: [f.request.sessionId],
  });
});
