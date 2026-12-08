import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { NODE_WORKER_BUNDLE_INSTALL_COMMAND } from "../../infra/node-commands.js";
import { createDeferredCore } from "../../shared/deferred.js";
import type { NodeWorkerPreparedWorkspaceInput } from "../../worker/node-workspace-prepared-protocol.js";
import { NODE_WORKSPACE_EMPTY_MANIFEST_REF } from "../../worker/node-workspace-transfer-protocol.js";
import type { NodeWorkerSupervisorTransport } from "../node-registry-private.js";
import type { WorkerInstallationArtifact } from "./bundle.js";
import { createGatewayNodeWorkerBundleInstaller } from "./node-worker-bundle-installer.js";
import { createNodeWorkerBundleTransferService } from "./node-worker-bundle-transfer-service.js";
import { createNodeWorkerBundleTestNode } from "./node-worker-bundle.test-support.js";
import { createNodeWorkerPreparedWorkspaceTransport } from "./node-worker-prepared-workspace-transport.js";
import { createNodeWorkspaceTransferService } from "./node-workspace-transfer-service.js";
import { createWorkerNodeProvisioning } from "./provider-node-provisioning.js";
import type { WorkerEnvironmentRecord } from "./store.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.useRealTimers());

function fixture(checkpointUpload = false) {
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
        ...(checkpointUpload
          ? {
              source: {
                kind: "repository",
                url: "https://github.com/acme/project.git",
                repositoryId: "123",
                owner: {
                  agent: { agentId: "main", provenance: null },
                  identity: { source: "anonymous" },
                },
              },
            }
          : { root: "/synthetic/repository" }),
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
    inspectLease: async () => ({ status: "active", sharedHost: false }),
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
  return { options, finish, commitReady, failBootstrap, record, workspace, artifact };
}

it.each([false, true])(
  "reaches READY after both provisioning operations lose the enrolled connection (checkpoint upload=%s)",
  async (checkpointUpload) => {
    const f = fixture(checkpointUpload);
    const uploadClaims: boolean[] = [];
    const first = createNodeWorkerBundleTestNode({ nodeId: "synthetic-node" });
    const replacement = { ...first, connId: "reconnected" };
    const reconnected = createDeferredCore();
    const seen = new Map<string, number>();
    const inspectLease = vi.fn(f.options.inspectLease);
    f.options.inspectLease = inspectLease;
    let current = first;
    const transport: NodeWorkerSupervisorTransport = {
      getCurrentNode: async (_nodeId, reconnect) => {
        if (reconnect?.afterConnId) {
          await reconnected.promise;
        }
        return current;
      },
      listCurrentNodes: async () => [current],
      hasCurrentRunner: () => true,
      isCurrent: (node) => node === current,
      invoke: async ({ command, node, params, isDispatchAuthorized }) => {
        if (command !== NODE_WORKER_BUNDLE_INSTALL_COMMAND) {
          const input = params as NodeWorkerPreparedWorkspaceInput;
          if (input.action === "register" && input.initialCheckpointCapture) {
            const tokens = input.initialCheckpointCapture;
            uploadClaims.push(
              (
                [
                  [tokens.checkpointToken, input.sourceManifestRef],
                  [tokens.publicationToken, NODE_WORKSPACE_EMPTY_MANIFEST_REF],
                ] as const
              ).every(([token, baseManifestRef]) =>
                Boolean(
                  workspaceTransfer.authorize({
                    token,
                    route: {
                      kind: "reconcile",
                      direction: "upload",
                      environmentId: f.record.environmentId,
                      baseManifestRef,
                    },
                  }),
                ),
              ),
            );
          }
        }
        seen.set(command, (seen.get(command) ?? 0) + 1);
        if (node === first) {
          if (seen.size === 2) {
            current = replacement;
            reconnected.resolve();
          }
          return { ok: false, error: { code: "DISCONNECTED", message: "node disconnected" } };
        }
        expect(isDispatchAuthorized()).toBe(true);
        return {
          ok: true,
          payload:
            command === NODE_WORKER_BUNDLE_INSTALL_COMMAND
              ? {
                  bundleHash: f.artifact.bundleHash,
                  openclawVersion: f.artifact.openclawVersion,
                  protocolFeatures: f.artifact.protocolFeatures,
                }
              : {
                  gatewayNamespace: "gateway",
                  environmentId: f.record.environmentId,
                  ...f.workspace,
                },
        };
      },
    };
    const transfer = createNodeWorkerBundleTransferService();
    const workspaceTransfer = createNodeWorkspaceTransferService({
      temporaryRoot: path.join(tempDirs.make("provisioning-reconnect-"), "transfers"),
      getOwner: () => ({ environment: f.record, credential: undefined }),
    });
    f.options.ensureNodeWorkerBundle = createGatewayNodeWorkerBundleInstaller({
      gatewayNamespace: "gateway",
      getTransport: () => transport,
      transfer,
      log: { info: () => {}, warn: () => {} },
    });
    f.options.registerPreparedWorkspace = createNodeWorkerPreparedWorkspaceTransport({
      store: { get: () => f.record, getCredential: () => undefined },
      placementStore: { get: () => undefined, getAsync: async () => undefined },
      gatewayNamespace: "gateway",
      getNodeTransport: () => transport,
      workspaceTransfer,
    }).registerPreparedWorkspace;
    try {
      await f.finish();
      expect(f.commitReady).toHaveBeenCalledOnce();
      expect(f.failBootstrap).not.toHaveBeenCalled();
      expect(inspectLease).toHaveBeenCalledOnce();
      expect(seen.get(NODE_WORKER_BUNDLE_INSTALL_COMMAND)).toBe(2);
      if (checkpointUpload) {
        expect(uploadClaims).toEqual([true, true]);
      } else {
        expect([...seen.values()]).toEqual([2, 2]);
      }
    } finally {
      transfer.closeAll();
      await workspaceTransfer.closeAll();
    }
  },
);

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
