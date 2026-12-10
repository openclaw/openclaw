import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { requireGit } from "../../agents/worktrees/git.js";
import { NodeWorkerPreparedWorkspaceRuntime } from "../../node-host/node-worker-prepared-workspace.js";
import type { WorkerProvider } from "../../plugins/types.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { sessionLog } from "../session-log.js";
import { FEATURES, preparedHarness } from "./placement-dispatch-prepared.test-support.js";
import { createWorkerPreparationIdentity } from "./preparation-identity.js";
import type { WorkerProjectPreparationIdentity } from "./preparation-identity.schema.js";
import { preparedRepositoryArtifactPath } from "./prepared-repository-checkpoint.js";
import { createProjectPreparationFixture } from "./project-preparation.test-support.js";
import * as support from "./service.test-support.js";
import { prepareWorkerProjectSnapshot, type WorkerProjectSnapshot } from "./workspace-git-base.js";

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  getRuntimeConfig: () => ({
    gateway: { nodes: { commands: { allow: ["codex.exec-server.stdio.v1"] } } },
  }),
}));

const profile = { settings: { region: "test" }, executionMode: "worker-turn" as const };
const target = { machineClass: "standard", platform: "linux", arch: "x64" };
const identityFor = (
  project: WorkerProjectSnapshot,
  overrides: Partial<Parameters<typeof createWorkerPreparationIdentity>[0]> = {},
) =>
  createWorkerPreparationIdentity({
    namespace: "gateway",
    providerId: "fake",
    profileId: "development",
    profileSnapshot: profile,
    project,
    target,
    artifacts: {
      nodeBootstrapSha256: "f".repeat(64),
      enabledPluginIds: [],
      workerBundleHash: support.BUNDLE_HASH,
      workerArchiveSha256: "b".repeat(64),
      openclawVersion: support.BOOTSTRAP_RECEIPT.openclawVersion,
      protocolFeatures: FEATURES,
    },
    ...overrides,
  });
const intentFor = (project: WorkerProjectSnapshot, preparation = identityFor(project)) => ({
  providerId: "fake",
  profileSnapshot: { ...profile, project: { ...project, preparation } },
});

async function refreshFixture(failRefresh = false, inspect?: WorkerProvider["inspect"]) {
  const directory = path.join(support.testState.root, "project");
  await fs.mkdir(directory);
  const source = await createProjectPreparationFixture(directory);
  const preparation = identityFor(source.project);
  const initial = await source.preparedOperation(undefined, {
    key: preparation.key,
    cacheKey: preparation.cacheKey,
  });
  const preparedA = (await initial.project.prepare(source)).preparedWorkspace!;
  initial.close();
  const env = {
    ...process.env,
    HOME: source.home,
    OPENCLAW_STATE_DIR: path.join(directory, "state"),
  };
  const runtime = new NodeWorkerPreparedWorkspaceRuntime(source.home, { env }, new Map(), true);
  onTestFinished(async () => {
    await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath(env));
  });
  const provision = vi.fn<WorkerProvider["provision"]>(async () => {
    throw new Error("Unexpected new lease during reserve adoption");
  });
  const refresh = vi.fn<NonNullable<WorkerProvider["refreshPreparedProject"]>>(
    async (_lease, project) => {
      if (failRefresh) {
        throw new Error("synthetic checkout refresh failure");
      }
      await project.prepare(source);
    },
  );
  const provider = support.createProvider({
    requiresNodeEnrollment: true,
    supportedExecutionModes: ["worker-turn"],
    supportsProjectPreparation: () => true,
    resolvePreparationTarget: () => target,
    provision,
    refreshPreparedProject: refresh,
    ...(inspect ? { inspect } : {}),
  });
  const fixture = await preparedHarness({
    project: source.project,
    preparation,
    provider,
    serviceOptions: {
      projectNamespace: "gateway",
      registerPreparedWorkspace: async ({ record, workspace, assertCurrent }) => {
        assertCurrent();
        await runtime.prepare({
          action: "register",
          gatewayNamespace: "gateway",
          environmentId: record.environmentId,
          ...workspace,
        });
        assertCurrent();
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
    environmentId: fixture.ready.environmentId,
    ...preparedA,
  });
  fixture.harness.environments.refreshPreparedEnvironment =
    fixture.workerService.refreshPreparedEnvironment;
  vi.mocked(fixture.harness.environments.getPreparedCandidates).mockImplementation(
    fixture.workerService.getPreparedCandidates,
  );
  vi.mocked(fixture.harness.environments.bindPreparedWorkspace).mockImplementation(
    fixture.workerService.bindPreparedWorkspace,
  );
  await fs.writeFile(path.join(source.repository, "input.txt"), "requested commit B\n");
  await requireGit(source.repository, ["commit", "--quiet", "-am", "B"]);
  const projectB = (await prepareWorkerProjectSnapshot({
    localPath: source.repository,
    namespace: "gateway",
  }))!;
  const intentB = intentFor(projectB);
  vi.mocked(fixture.harness.environments.prepareProjectIntent).mockResolvedValue(intentB);
  return {
    ...fixture,
    source,
    projectB,
    intentB,
    preparedA,
    runtime,
    provision,
    refresh,
    provider,
  };
}

describe("ready reserve refresh during dispatch", () => {
  support.setupWorkerEnvironmentServiceSuite();

  it.each([1, 2, 3, 4, 5])(
    "yields READY reserve inspection to exact dispatch (sample %s)",
    async () => {
      const entered = createDeferred();
      const release = createDeferred();
      let inspectionSignal: AbortSignal | undefined;
      let providerElapsedMs = 0;
      let adoptionWaitMs: number | undefined;
      const inspect = vi.fn<WorkerProvider["inspect"]>(async (lease) => {
        if (inspect.mock.calls.length === 2) {
          inspectionSignal = lease.signal;
          entered.resolve();
          await release.promise;
          // Replay the recorded reserveExact stall without a timer or live provider.
          providerElapsedMs += 3_724;
        }
        return { status: "active", sharedHost: false };
      });
      const f = await preparedHarness({
        provider: support.createProvider({
          requiresNodeEnrollment: true,
          supportedExecutionModes: ["worker-turn"],
          inspect,
        }),
      });
      onTestFinished(() => release.resolve());
      await f.workerService.reconcileEnvironment(f.ready.environmentId);
      const maintenance = f.workerService.reconcileEnvironment(f.ready.environmentId);
      await entered.promise;
      let yielded = false;
      f.harness.environments.refreshPreparedEnvironment = (request) => {
        const startedAtMs = providerElapsedMs;
        const adoption = f.workerService.refreshPreparedEnvironment(request).then((record) => {
          adoptionWaitMs = providerElapsedMs - startedAtMs;
          return record;
        });
        yielded = inspectionSignal?.aborted === true;
        if (!yielded) {
          release.resolve();
        }
        return adoption;
      };

      const active = await f.harness.service.dispatch(f.request);
      await maintenance;
      release.resolve();
      console.info("reserve inspection replay", { providerBudgetMs: 3_724, adoptionWaitMs });

      expect(active).toMatchObject({ state: "active", environmentId: f.ready.environmentId });
      expect(f.harness.environments.createWithRequest).not.toHaveBeenCalled();
      expect(inspect).toHaveBeenCalledTimes(2);
      expect(yielded).toBe(true);
      expect(adoptionWaitMs).toBe(0);
      expect(f.store.get(f.ready.environmentId)?.preparation?.consumedAtMs).not.toBeNull();
    },
  );

  it("confirms custody again when a ready reserve's provider instance changes", async () => {
    const observed = vi.fn(async () => ({ status: "active" as const, sharedHost: false }));
    const replaced = vi.fn(async () => ({ status: "active" as const, sharedHost: false }));
    const createProvider = (inspect: WorkerProvider["inspect"]) =>
      support.createProvider({
        requiresNodeEnrollment: true,
        supportedExecutionModes: ["worker-turn"],
        inspect,
      });
    let provider = createProvider(observed);
    const f = await preparedHarness({
      provider,
      serviceOptions: { resolveProvider: () => provider },
    });
    await f.workerService.reconcileEnvironment(f.ready.environmentId);
    expect(observed).toHaveBeenCalledOnce();
    provider = createProvider(replaced);
    f.harness.environments.refreshPreparedEnvironment = f.workerService.refreshPreparedEnvironment;

    const active = await f.harness.service.dispatch(f.request);

    expect(active).toMatchObject({ state: "active", environmentId: f.ready.environmentId });
    expect(replaced).toHaveBeenCalledOnce();
    expect(f.harness.environments.createWithRequest).not.toHaveBeenCalled();
  });

  it("replaces an exact-match reserve whose lease disappeared before adoption", async () => {
    const { harness, ready, request, workerService, store } = await preparedHarness({
      provider: support.createProvider({ inspect: async () => ({ status: "unknown" }) }),
    });
    harness.environments.refreshPreparedEnvironment = workerService.refreshPreparedEnvironment;

    const placement = await harness.service.dispatch({
      ...request,
      idempotencyKey: `session-dispatch:${request.sessionId}:1`,
    });

    expect(placement.state).toBe("active");
    expect(placement.environmentId).not.toBe(ready.environmentId);
    expect(store.get(ready.environmentId)?.state).toBe("destroyed");
  });

  it("adopts A for B without allocating and republishes B before the node binds", async () => {
    const f = await refreshFixture();
    const info = vi.spyOn(sessionLog, "info").mockImplementation(() => {});
    const placement = await f.harness.service.dispatch(f.request);

    expect(placement).toMatchObject({ state: "active", environmentId: f.ready.environmentId });
    expect(f.harness.environments.createWithRequest).not.toHaveBeenCalled();
    expect(f.provision).not.toHaveBeenCalled();
    expect(f.refresh).toHaveBeenCalledOnce();
    expect(f.refresh.mock.calls[0]?.[0]).toMatchObject({ leaseId: f.ready.leaseId });
    expect(await requireGit(f.preparedA.workspaceDir, ["rev-parse", "HEAD"])).toBe(
      f.projectB.baseCommit,
    );
    expect(await fs.readFile(path.join(f.preparedA.workspaceDir, "input.txt"), "utf8")).toBe(
      "requested commit B\n",
    );
    const baseline = await f.runtime.store!.find(f.ready.environmentId);
    expect(baseline).toMatchObject({ state: "bound", session_id: f.request.sessionId });
    expect(baseline?.source_manifest_ref).not.toBe(f.preparedA.sourceManifestRef);
    const manifest = JSON.parse(
      await fs.readFile(
        path.join(
          f.preparedA.homeDir,
          ".openclaw-worker/manifests",
          `${baseline!.source_manifest_ref.slice(7)}.json`,
        ),
        "utf8",
      ),
    );
    expect(manifest.baseCommit).toBe(f.projectB.baseCommit);
    expect(f.store.get(f.ready.environmentId)?.profileSnapshot.project).toMatchObject({
      baseCommit: f.projectB.baseCommit,
    });
    expect(info).toHaveBeenCalledWith("Prepared worker adopted", {
      mode: "refreshed",
      elapsedMs: expect.any(Number),
    });
  });

  it("adopts a presence-refreshed reserve without repeating its confirmed inspection", async () => {
    const entered = createDeferred();
    const release = createDeferred();
    let inspectionSignal: AbortSignal | undefined;
    let providerElapsedMs = 0;
    let adoptionWaitMs: number | undefined;
    const inspect = vi.fn<WorkerProvider["inspect"]>(async ({ signal }) => {
      if (inspect.mock.calls.length === 2) {
        inspectionSignal = signal;
        entered.resolve();
        await release.promise;
        // S4's background inspection ended 49 ms after dispatch began.
        providerElapsedMs += 49;
        throw new Error("Recorded provider inspection cancelled");
      } else if (inspect.mock.calls.length > 2) {
        // Recorded foreground inspection 7ae2fac8d86a occupied 2,633 ms.
        providerElapsedMs += 2_633;
      }
      return { status: "active", sharedHost: false };
    });
    const f = await refreshFixture(false, inspect);
    onTestFinished(() => release.resolve());
    const obsolete = path.join(
      preparedRepositoryArtifactPath(f.ready.environmentId),
      "obsolete.git",
    );
    await fs.mkdir(obsolete, { recursive: true });
    await fs.writeFile(path.join(obsolete, "setup-output"), "superseded preparation artifacts");
    await f.workerService.refreshPreparedEnvironment({
      environmentId: f.ready.environmentId,
      ownerEpoch: f.ready.ownerEpoch,
      intent: f.intentB,
      idle: true,
      assertCurrent: () => {},
    });
    expect(f.refresh).toHaveBeenCalledOnce();
    await expect(fs.access(obsolete)).rejects.toMatchObject({ code: "ENOENT" });
    expect(f.store.get(f.ready.environmentId)).toMatchObject({
      state: "ready",
      preparation: { consumedAtMs: null },
      profileSnapshot: { project: { baseCommit: f.projectB.baseCommit } },
    });
    const maintenance = f.workerService.reconcileEnvironment(f.ready.environmentId);
    await entered.promise;
    f.harness.environments.refreshPreparedEnvironment = (request) => {
      const startedAtMs = providerElapsedMs;
      const adoption = f.workerService.refreshPreparedEnvironment(request).then((record) => {
        adoptionWaitMs = providerElapsedMs - startedAtMs;
        return record;
      });
      if (!inspectionSignal?.aborted) {
        release.resolve();
      }
      return adoption;
    };
    const info = vi.spyOn(sessionLog, "info").mockImplementation(() => {});
    const active = await f.harness.service.dispatch(f.request);
    await maintenance;
    release.resolve();
    console.info("presence inspection replay", { foregroundProviderMs: 2_633, adoptionWaitMs });
    expect(active).toMatchObject({ state: "active", environmentId: f.ready.environmentId });
    expect(adoptionWaitMs).toBe(0);
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(f.refresh).toHaveBeenCalledOnce();
    expect(f.provision).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith("Prepared worker adopted", {
      mode: "exact",
      elapsedMs: expect.any(Number),
    });
    expect(await f.runtime.store!.find(f.ready.environmentId)).toMatchObject({
      state: "bound",
      session_id: f.request.sessionId,
    });
  });

  it("retires an interrupted refresh after restart without waiting for repository admission", async () => {
    const f = await refreshFixture();
    await f.store.refreshIdlePreparedProject({
      environmentId: f.ready.environmentId,
      ownerEpoch: f.ready.ownerEpoch,
      preparationKey: identityFor(f.projectB).key,
      profileSnapshot: f.intentB.profileSnapshot,
      phase: "begin",
    });
    await support.reopenWorkerEnvironmentStore();
    const demand = createDeferred<undefined>();
    const recovered = support.createService(f.provider, {
      presenceDemandStore: {
        read: () => demand.promise,
        write: async () => undefined,
      },
    });
    try {
      await recovered.reconcileOnce();
      expect(support.testState.store.get(f.ready.environmentId)).toMatchObject({
        state: "destroyed",
      });
      expect(recovered.getPreparedCandidates(f.intentB)).toEqual([]);
      expect(f.refresh).not.toHaveBeenCalled();
    } finally {
      demand.resolve(undefined);
      await recovered.stop();
    }
  });

  it("retains profile, recipe, runtime and repository isolation and prefers exact commits", async () => {
    const f = await refreshFixture();
    const incompatible: WorkerProjectPreparationIdentity[] = [
      identityFor(f.projectB, { profileId: "other-profile" }),
      identityFor(f.projectB, { setupRecipe: "a".repeat(40) }),
      identityFor(f.projectB, {
        artifacts: { ...identityFor(f.projectB).artifacts, workerBundleHash: "0".repeat(64) },
      }),
      identityFor({ ...f.projectB, key: "0".repeat(64) }),
    ];
    for (const preparation of incompatible) {
      expect(f.workerService.getPreparedCandidates(intentFor(f.projectB, preparation))).toEqual([]);
    }
    expect(
      f.workerService.getPreparedCandidates(f.intentB).map((row) => row.environmentId),
    ).toEqual([f.ready.environmentId]);
    const exact = await f.store.createIntent({
      environmentId: "exact-reserve",
      profileId: f.ready.profileId,
      providerId: "fake",
      profileSnapshot: f.intentB.profileSnapshot,
      provisionOperationId: "exact-reserve",
      preparation: {
        purpose: "reserve",
        key: identityFor(f.projectB).key,
        demandAtMs: 900,
        expiresAtMs: 10_000,
      },
    });
    await f.store.transition({
      environmentId: exact.environmentId,
      from: "requested",
      to: "provisioning",
    });
    await f.store.transition({
      environmentId: exact.environmentId,
      from: "provisioning",
      to: "ready",
      patch: {
        leaseId: "exact-lease",
        nodeDeviceId: "exact-node",
        sharedHost: false,
        ...support.readyPatch(exact.environmentId, {
          ...support.BOOTSTRAP_RECEIPT,
          protocolFeatures: FEATURES,
        }),
      },
    });
    expect(
      f.workerService.getPreparedCandidates(f.intentB).map((row) => row.environmentId),
    ).toEqual([exact.environmentId, f.ready.environmentId]);
    delete f.provider.refreshPreparedProject;
    expect(
      f.workerService.getPreparedCandidates(f.intentB).map((row) => row.environmentId),
    ).toEqual([exact.environmentId]);
    expect(f.store.get(f.ready.environmentId)?.preparation?.consumedAtMs).toBeNull();
  });

  it("retires a failed refresh and completes dispatch through the normal path", async () => {
    const f = await refreshFixture(true);
    const warn = vi.spyOn(sessionLog, "warn").mockImplementation(() => {});
    const placement = await f.harness.service.dispatch({
      ...f.request,
      idempotencyKey: `session-dispatch:${f.request.sessionId}:1`,
    });

    expect(placement.state).toBe("active");
    expect(placement.environmentId).not.toBe(f.ready.environmentId);
    expect(f.refresh).toHaveBeenCalledOnce();
    expect(f.harness.environments.createWithRequest).toHaveBeenCalledOnce();
    expect(f.harness.environments.destroy).toHaveBeenCalledWith(f.ready.environmentId);
    expect(f.store.get(f.ready.environmentId)?.state).toBe("destroyed");
    expect((await f.runtime.store!.find(f.ready.environmentId))?.state).toBe("available");
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("synthetic checkout refresh failure"),
    );
  });

  it.each(["abort", "authority"])("does not fall back after refresh loses %s", async (loss) => {
    const f = await refreshFixture();
    const abort = new AbortController();
    let authorized = true;
    f.refresh.mockImplementation(async () => {
      await Promise.resolve();
      if (loss === "abort") {
        abort.abort(new Error("synthetic dispatch aborted"));
      } else {
        authorized = false;
      }
      throw new Error("synthetic refresh interrupted");
    });
    await expect(
      f.harness.service.dispatch(
        f.request,
        undefined,
        () => {
          if (!authorized) {
            throw new Error("synthetic dispatch authority revoked");
          }
        },
        abort.signal,
      ),
    ).rejects.toThrow(/synthetic dispatch (aborted|authority revoked)/);
    expect(f.harness.environments.createWithRequest).not.toHaveBeenCalled();
    expect(f.harness.environments.attachSession).not.toHaveBeenCalled();
  });
});
