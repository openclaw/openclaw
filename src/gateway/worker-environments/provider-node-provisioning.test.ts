import { afterEach, expect, it, vi } from "vitest";
import type { WorkerInstallationArtifact } from "./bundle.js";
import { createWorkerNodeProvisioning } from "./provider-node-provisioning.js";
import type { WorkerEnvironmentRecord } from "./store.js";

afterEach(() => vi.useRealTimers());

function fixture() {
  const artifact = {
    install: "bundle",
    tarballSha256: "b".repeat(64),
    tarballBytes: 1,
    tarballPath: "/synthetic/worker.tgz",
    bundleHash: "c".repeat(64),
    openclawVersion: "2026.12.1",
    protocolFeatures: [],
  } satisfies WorkerInstallationArtifact;
  const record: WorkerEnvironmentRecord = {
    environmentId: "synthetic-environment",
    providerId: "synthetic",
    profileId: "synthetic",
    profileSnapshot: {
      settings: {},
      project: {
        root: "/synthetic/repository",
        key: "a".repeat(64),
        baseCommit: "a".repeat(40),
        preparation: {
          key: "d".repeat(64),
          cacheKey: "e".repeat(64),
          contractVersion: 2,
          target: { platform: "linux", machineClass: "small" },
          artifacts: {
            nodeBootstrapSha256: "f".repeat(64),
            workerBundleHash: artifact.bundleHash,
            workerArchiveSha256: artifact.tarballSha256,
            openclawVersion: artifact.openclawVersion,
            enabledPluginIds: [],
            protocolFeatures: [],
          },
        },
      },
    },
    preparation: null,
    provisionOperationId: "synthetic-provision",
    resourceReceipt: null,
    retention: null,
    nodeSetupId: "synthetic-setup",
    nodeDeviceId: "synthetic-node",
    sharedHost: false,
    desktop: null,
    bootstrapReceipt: null,
    ownerEpoch: 1,
    teardownTerminalState: null,
    attachedSessionIds: [],
    lastError: null,
    createdAtMs: 0,
    updatedAtMs: 0,
    stateChangedAtMs: 0,
    lastActivatedAtMs: null,
    idleSinceAtMs: null,
    destroyRequestedAtMs: null,
    state: "provisioning",
    leaseId: null,
    sshEndpoint: null,
  };
  const workspace = {
    preparationKey: "d".repeat(64),
    cacheKey: "e".repeat(64),
    workspaceDir: "/synthetic/workspace",
    homeDir: "/synthetic/home",
    sourceManifestRef: `sha256:${"a".repeat(64)}`,
    preparedManifestRef: `sha256:${"b".repeat(64)}`,
  };
  const commitReady = vi.fn(async () => record);
  const failBootstrap = vi.fn<Parameters<typeof createWorkerNodeProvisioning>[0]["failBootstrap"]>(
    async (_record, _leaseId, _provider, error) => {
      throw error;
    },
  );
  const options: Parameters<typeof createWorkerNodeProvisioning>[0] = {
    store: { get: () => record, hasSessionAttachment: async () => false },
    ownerSignal: new AbortController().signal,
    isStopping: () => false,
    prepareInstallation: async () => artifact,
    ensureNodeWorkerBundle: async () => artifact,
    registerPreparedWorkspace: async () => {},
    move: async () => record,
    saveError: async () => record,
    commitReady,
    failBootstrap,
  };
  const lease = {
    leaseId: "synthetic-lease",
    node: { deviceId: "synthetic-node" },
    sharedHost: false,
  };
  const finish = () =>
    createWorkerNodeProvisioning(options).finish(
      record,
      lease,
      {
        id: "synthetic",
        resolveAllocation: async () => ({ leaseId: lease.leaseId, sharedHost: false }),
        provision: vi.fn(),
        inspect: vi.fn(),
        destroy: vi.fn(),
      },
      options.ownerSignal,
      { leaseId: lease.leaseId, sharedHost: false, desktop: null },
      artifact,
      undefined,
      workspace,
    );
  return { options, finish, commitReady, failBootstrap };
}

it("overlaps worker installation and repository registration with recorded snapshot-fork timings", async () => {
  vi.useFakeTimers();
  const f = fixture();
  // S2 worker install and the observed interval from its completion to provision's end.
  const installationMs = 13_585;
  const registrationMs = 13_436;
  f.options.ensureNodeWorkerBundle = async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, installationMs);
    });
    return { bundleHash: "c".repeat(64), openclawVersion: "2026.12.1", protocolFeatures: [] };
  };
  f.options.registerPreparedWorkspace = async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, registrationMs);
    });
  };
  const started = Date.now();
  const finishing = f.finish();
  await vi.runAllTimersAsync();
  await finishing;
  const elapsedMs = Date.now() - started;
  console.log(
    JSON.stringify({
      workload: "recorded S2 post-enrollment",
      installationMs,
      registrationMs,
      elapsedMs,
    }),
  );
  expect(elapsedMs).toBe(Math.max(installationMs, registrationMs));
  expect(f.commitReady).toHaveBeenCalledOnce();
  expect(f.failBootstrap).not.toHaveBeenCalled();
});

it.each(["installation", "registration"] as const)(
  "settles both operations before cleanup when %s fails",
  async (failure) => {
    vi.useFakeTimers();
    const f = fixture();
    const error = new Error(`${failure} failed`);
    const settled: string[] = [];
    const run = async (operation: string) => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, operation === failure ? 1 : 100);
      });
      settled.push(operation);
      if (operation === failure) {
        throw error;
      }
    };
    f.options.ensureNodeWorkerBundle = async () => {
      await run("installation");
      return { bundleHash: "c".repeat(64), openclawVersion: "2026.12.1", protocolFeatures: [] };
    };
    f.options.registerPreparedWorkspace = async () => run("registration");
    const finishing = expect(f.finish()).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.failBootstrap).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    await finishing;
    expect(settled.toSorted()).toEqual(["installation", "registration"]);
    expect(f.failBootstrap).toHaveBeenCalledWith(
      expect.anything(),
      "synthetic-lease",
      expect.anything(),
      error,
      expect.anything(),
    );
    expect(f.commitReady).not.toHaveBeenCalled();
  },
);
