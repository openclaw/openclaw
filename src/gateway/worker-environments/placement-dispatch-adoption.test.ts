import { performance } from "node:perf_hooks";
import { afterEach, expect, it, vi } from "vitest";
import { getSessionRepositoryWorkspaceStore } from "../../state/session-repository-workspaces.js";
import { FEATURES, preparedHarness } from "./placement-dispatch-prepared.test-support.js";
import { REQUEST } from "./placement-dispatch-test-fixtures.js";
import { createWorkerPreparationIdentity } from "./preparation-identity.js";
import { PRESENCE_REPOSITORY } from "./prepared-pool.test-support.js";
import { nodeArtifacts } from "./provider-lifecycle.test-support.js";
import * as support from "./service.test-support.js";

const admit = vi.hoisted(() =>
  vi.fn<typeof import("./repository-project-admission.js").prepareRepositoryWorkerProjectSource>(),
);
// mock-isolation: Fix repository I/O while exercising the real dispatch and admission handoff.
vi.mock("./repository-project-admission.js", () => ({
  prepareRepositoryWorkerProjectSource: admit,
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  getRuntimeConfig: () => ({}),
}));

support.setupWorkerEnvironmentServiceSuite();
afterEach(() => vi.restoreAllMocks());

// Fixed source/provider I/O measures Gateway dispatch overhead and work counts;
// real GitHub, node filesystem scans and checkpoint transfer remain live-proof gaps.
it.each([1, 2, 3, 4, 5])("admits an exact repository reserve once (sample %s)", async () => {
  const timings: Record<string, { calls: number; ms: number }> = {};
  const measure = async <T>(phase: string, run: () => Promise<T>) => {
    const start = performance.now();
    try {
      return await run();
    } finally {
      const entry = (timings[phase] ??= { calls: 0, ms: 0 });
      entry.calls++;
      entry.ms += performance.now() - start;
    }
  };
  const project = structuredClone(PRESENCE_REPOSITORY);
  const assertCurrent = () => {};
  admit.mockReset().mockImplementation(async (input) =>
    measure("sourceAdmission", async () => {
      input.assertCurrent();
      assertCurrent();
      return {
        project,
        recipe: undefined,
        setupRecipe: undefined,
        assertCurrent,
        revalidate: async () => measure("sourceRevalidation", async () => assertCurrent()),
      };
    }),
  );
  const target = { machineClass: "standard", platform: "linux", arch: "x64" };
  const artifacts = { ...nodeArtifacts().artifacts, protocolFeatures: FEATURES };
  const profileSnapshot = {
    install: "bundle" as const,
    settings: { region: "test" },
    executionMode: "worker-turn" as const,
  };
  const preparation = createWorkerPreparationIdentity({
    namespace: "gateway",
    providerId: "fake",
    profileId: REQUEST.profileId,
    profileSnapshot,
    project,
    target,
    artifacts,
  });
  const repository = await getSessionRepositoryWorkspaceStore().create({
    agentId: REQUEST.agentId,
    sessionKey: REQUEST.sessionKey,
    url: project.source.url,
    assertCurrent,
  });
  const inspect = vi.fn(async () =>
    measure("providerInspect", async () => ({ status: "active" as const, sharedHost: false })),
  );
  const bound = {
    workspaceDir: "/worker/workspace",
    homeDir: "/worker/home",
    sourceManifestRef: `sha256:${"b".repeat(64)}`,
    preparedManifestRef: `sha256:${"b".repeat(64)}`,
  };
  const bind = vi.fn<NonNullable<support.WorkerEnvironmentServiceOptions["bindPreparedWorkspace"]>>(
    async (input) => {
      expect(input).not.toHaveProperty("admittedIntent");
      const { environmentId, preparationKey, cacheKey } = input;
      return measure("nodeBind", async () => ({
        ...bound,
        gatewayNamespace: "gateway",
        environmentId,
        preparationKey,
        cacheKey,
      }));
    },
  );
  const f = await preparedHarness({
    project,
    preparation,
    repository: { ...repository, baseCommit: project.baseCommit },
    provider: support.createProvider({
      requiresNodeEnrollment: true,
      supportedExecutionModes: ["worker-turn"],
      supportsProjectPreparation: () => true,
      resolvePreparationTarget: () => target,
      inspect,
    }),
    serviceOptions: {
      projectNamespace: "gateway",
      prepareNodeArtifacts: async () => ({ artifacts, assertCurrent }),
      bindPreparedWorkspace: bind,
    },
  });
  f.harness.environments.prepareProjectIntent = f.workerService.prepareProjectIntent;
  f.harness.environments.refreshPreparedEnvironment = f.workerService.refreshPreparedEnvironment;
  f.harness.environments.bindPreparedWorkspace = f.workerService.bindPreparedWorkspace;
  vi.mocked(f.harness.environments.getPreparedCandidates).mockImplementation(
    f.workerService.getPreparedCandidates,
  );
  // Model a reserve already observed by this Gateway's lifecycle owner.
  // The restart case, without this observation, must still inspect its lease.
  await f.workerService.reconcileEnvironment(f.ready.environmentId);
  expect(inspect).toHaveBeenCalledOnce();
  inspect.mockClear();
  delete timings.providerInspect;
  const startTunnel = vi.mocked(f.harness.environments.startTunnel);
  const ordinaryTunnel = startTunnel.getMockImplementation()!;
  startTunnel.mockImplementation(async (request) => {
    const tunnel = await ordinaryTunnel(request);
    tunnel.syncWorkspace = async () =>
      measure("repositorySync", async () => ({
        mode: "repository" as const,
        remoteWorkspaceDir: bound.workspaceDir,
        baseCommit: project.baseCommit,
        baseManifestRef: bound.sourceManifestRef,
        manifestRef: bound.preparedManifestRef,
      }));
    tunnel.reconcileWorkspace = async () =>
      measure("checkpoint", async () => ({
        manifestRef: bound.preparedManifestRef,
        changed: false,
        verifyStable: async () => {},
        verifyLocalStable: async () => {},
        publishStagedResult: async () => {},
        discardPreparedStagedResult: async () => {},
      }));
    return tunnel;
  });
  const placement = await measure("dispatch", () => f.harness.service.dispatch(f.request));
  console.info("adoption timings", JSON.stringify(timings));
  expect(placement).toMatchObject({ state: "active", environmentId: f.ready.environmentId });
  expect(f.harness.environments.createWithRequest).not.toHaveBeenCalled();
  expect(admit).toHaveBeenCalledOnce();
  expect(timings.sourceRevalidation?.calls ?? 0).toBe(0);
  expect(inspect).not.toHaveBeenCalled();
});
