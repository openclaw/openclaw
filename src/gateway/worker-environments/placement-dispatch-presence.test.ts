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

it("refreshes an authorized recipe reserve through presence before exact dispatch", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", support.testState.root);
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
  const refresh = vi.fn<NonNullable<WorkerProvider["refreshPreparedProject"]>>(
    async (_lease, project) => {
      await project.prepare(git.transport);
    },
  );
  const provision = vi.fn<WorkerProvider["provision"]>(async () => {
    throw new Error("Unexpected foreground allocation");
  });
  const provider = support.createProvider({
    requiresNodeEnrollment: true,
    supportedExecutionModes: ["worker-turn"],
    supportsProjectPreparation: () => true,
    resolvePreparationTarget: () => ({ machineClass: "standard", platform: "linux", arch: "x64" }),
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
    executionMode: "worker-turn",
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
  const pinned = await repositories.bindBase({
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
  const warn = vi.fn();
  const f = await preparedHarness({
    intent: initial,
    repository: { ...pinned, baseCommit: git.later },
    project,
    preparation,
    provider,
    serviceOptions: {
      projectNamespace: "gateway",
      prepareNodeArtifacts: async () => artifacts(),
      logger: { warn },
      resolveHumanPresenceDemand: () => ({
        profileId: "development",
        executionMode: "worker-turn",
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
  const active = await f.harness.service.dispatch({ ...f.request, runSetupScript: true });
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
