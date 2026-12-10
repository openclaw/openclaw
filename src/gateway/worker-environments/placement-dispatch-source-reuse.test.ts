import { afterEach, expect, it, vi } from "vitest";
import { getSessionRepositoryWorkspaceStore } from "../../state/session-repository-workspaces.js";
import { FEATURES, preparedHarness } from "./placement-dispatch-prepared.test-support.js";
import { REQUEST, MANIFEST_REF } from "./placement-dispatch-test-fixtures.js";
import type { WorkerProviderPreparedIntent } from "./preparation-identity.js";
import { createPreparedPoolPresence } from "./prepared-pool-presence.js";
import type { PreparedPoolPresenceDemand } from "./prepared-pool-presence.types.js";
import { createWorkerProviderIntent } from "./provider-intent.js";
import { nodeArtifacts } from "./provider-lifecycle.test-support.js";
import * as support from "./service.test-support.js";

// Keep native credential discovery deterministic; identity selection/admission stays real.
vi.mock("../../agents/github-read-identity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/github-read-identity.js")>()),
  readCachedNativeGitHubToken: async () => undefined,
}));

support.setupWorkerEnvironmentServiceSuite((config) => {
  config.agents = { entries: { main: {} } };
  config.cloudWorkers!.profiles!.development!.readyWorkers = 0;
});
afterEach(() => vi.unstubAllGlobals());

it("reuses READY presence source admission when dispatch explicitly selects the default machine", async () => {
  const commit = "a".repeat(40);
  const tree = "b".repeat(40);
  const url = "https://github.com/acme/public-source.git";
  const fetches = vi.fn<typeof fetch>(async (input) => {
    const pathname = new URL(input instanceof Request ? input.url : input).pathname;
    if (pathname.includes("/git/commits/")) {
      return Response.json({ sha: commit, tree: { sha: tree } });
    }
    if (pathname.includes("/git/trees/")) {
      return Response.json({ sha: tree, truncated: false, tree: [] });
    }
    return Response.json({ node_id: "R_public_source", clone_url: url, private: false });
  });
  vi.stubGlobal("fetch", fetches);
  const provider = support.createProvider({
    requiresNodeEnrollment: true,
    supportedExecutionModes: ["worker-turn"],
    supportsProjectPreparation: () => true,
    resolvePreparationTarget: (_profile, machineClass = "standard", platform = "linux") => ({
      machineClass,
      platform,
      arch: "x64",
    }),
  });
  const artifacts = { ...nodeArtifacts().artifacts, protocolFeatures: FEATURES };
  const owner = createWorkerProviderIntent({
    store: support.testState.store,
    getConfig: () => support.testState.config,
    projectNamespace: "gateway",
    providerFor: () => provider,
    prepareNodeArtifacts: async () => ({ artifacts }),
    resumeProvision: async (record) => record,
    isStopping: () => false,
    withLock: async (_id, task) => task(),
  });
  let intent: WorkerProviderPreparedIntent | undefined;
  let demand: PreparedPoolPresenceDemand | undefined;
  const presence = createPreparedPoolPresence(
    {
      store: support.testState.store,
      getConfig: () => support.testState.config,
      prepareIntent: async (...args) => (intent = await owner.prepareIntent(...args)),
      assertIntentCurrent: owner.assertPreparedIntentCurrent,
      resolveHumanPresenceDemand: () => ({
        profileId: "development",
        executionMode: "worker-turn",
        repository: { agentId: "main", url, ref: commit },
      }),
      presenceDemandStore: {
        read: async () => demand,
        write: async (value) => (demand = value ?? undefined),
      },
      now: () => support.testState.nowMs,
      signal: new AbortController().signal,
      schedule: async () => {},
    },
    new Map(),
  );
  await presence.set(true);
  await presence.maintain();
  expect(fetches).toHaveBeenCalled();
  const project = intent!.profileSnapshot.project!;
  const repository = await getSessionRepositoryWorkspaceStore().create({
    agentId: REQUEST.agentId,
    sessionKey: REQUEST.sessionKey,
    url,
    assertCurrent: () => {},
  });
  // Provider/node I/O is fixed; the real presence admission supplies READY's intent.
  const f = await preparedHarness({
    intent,
    project,
    preparation: project.preparation,
    repository: { ...repository, baseCommit: commit },
    provider,
  });
  f.harness.environments.prepareProjectIntent = owner.prepareIntent;
  const startTunnel = vi.mocked(f.harness.environments.startTunnel);
  const ordinaryTunnel = startTunnel.getMockImplementation()!;
  startTunnel.mockImplementation(async (request) => {
    const tunnel = await ordinaryTunnel(request);
    tunnel.syncWorkspace = async () => ({
      mode: "repository",
      remoteWorkspaceDir: "/worker/workspace",
      baseCommit: commit,
      baseManifestRef: MANIFEST_REF,
      manifestRef: MANIFEST_REF,
    });
    tunnel.reconcileWorkspace = async () => ({
      manifestRef: MANIFEST_REF,
      changed: false,
      verifyStable: async () => {},
      verifyLocalStable: async () => {},
      publishStagedResult: async () => {},
      discardPreparedStagedResult: async () => {},
    });
    return tunnel;
  });
  fetches.mockClear();
  const readNativeCredential = vi.fn(async () => undefined);
  const active = await f.harness.service.dispatch({
    ...f.request,
    machineClass: "standard",
    os: "linux",
    readNativeCredential,
  });
  expect(active).toMatchObject({ state: "active", environmentId: f.ready.environmentId });
  expect(readNativeCredential).toHaveBeenCalled();
  expect(fetches).not.toHaveBeenCalled();
  expect(f.harness.environments.createWithRequest).not.toHaveBeenCalled();
});
