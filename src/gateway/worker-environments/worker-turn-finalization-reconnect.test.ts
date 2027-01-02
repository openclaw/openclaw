import assert from "node:assert/strict";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { installSessionPlacementAdmissionProvider } from "../../agents/session-placement-admission.js";
import { getRuntimeConfig } from "../../config/config.js";
import { NODE_WORKER_ENVIRONMENT_STOP_COMMAND } from "../../infra/node-commands.js";
import { NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE } from "../../infra/node-runner-inventory.js";
import { NodeWorkerWorkspaceQuiescence } from "../../node-host/node-worker-workspace-quiescence.js";
import { waitForSessionRunEnd } from "../../sessions/session-controller.run-end.test-support.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import type { NodeWorkerWorkspaceExecInput } from "../../worker/node-workspace-protocol.js";
import { createNodeRegistryRuntime, updateNodeRunnerInventory } from "../node-registry-private.js";
import { NodeRegistry } from "../node-registry.js";
import { makeClient, registerNodeSession } from "../node-registry.test-helpers.js";
import { createGatewayWorkerPlacementReclaimBarriers } from "../server-worker-placement-reclaim.js";
import { installWorkerPlacementReconcileGuard } from "../server-worker-placement-reconcile-guard.js";
import { createWorkerWorkspaceRecoveryPreparer } from "../server-worker-placement-session-target.js";
import { attachGatewayWsConnectionHandler } from "../server/ws-connection.js";
import {
  attachGatewayWsForTest,
  createGatewayWsTestRequestContext,
  createGatewayWsTestSocket,
} from "../server/ws-connection.test-helpers.js";
import type { GatewayWsMessageHandlerParams } from "../server/ws-connection/message-handler-types.js";
import { hashWorkerCredential } from "./credential.js";
import { createNodeWorkerTunnelManager } from "./node-worker-tunnel.js";
import * as nodeSupport from "./node-worker-tunnel.test-support.js";
import { coordinateWorkerPlacementDispatch } from "./placement-dispatch-coordinator.js";
import { createHarness } from "./placement-dispatch-test-harness.js";
import { writePlacementEnvironmentFixture } from "./placement-test-fixtures.js";
import { createWorkerSessionPlacementGate } from "./placement-worker-gate.js";
import type { WorkerPlacementRedispatch } from "./service-contract.js";
import { createWorkerEnvironmentService } from "./service.js";
import { createWorkerEnvironmentStore } from "./store.js";
import type { WorkerTunnelHandle } from "./tunnel-contract.js";
import { WorkerWorkspaceReconciliationError } from "./worker-turn-failure.js";
import * as worker from "./worker-turn-launcher.test-support.js";
import { WorkerWorkspaceFinalFenceError } from "./workspace-finalize.js";
import { createWorkerWorkspaceOperationCoordinator } from "./workspace-operation-coordinator.js";

const handshake = vi.hoisted(() => ({
  pending: [] as GatewayWsMessageHandlerParams[],
}));
// mock-isolation: Admit synthetic paired nodes while retaining the real heartbeat and socket-close owners.
vi.mock("../server/ws-connection/message-handler.js", () => ({
  attachGatewayWsMessageHandler: (params: GatewayWsMessageHandlerParams) => {
    handshake.pending.push(params);
  },
}));

beforeEach(worker.setupWorkerTurnLauncherTest);
afterEach(() => {
  vi.useRealTimers();
});
afterEach(worker.cleanupWorkerTurnLauncherTest);

it("settles a remote-exec result after heartbeat timeout retires final verification's tunnel and the same node reconnects", async ({
  signal,
}) => {
  await worker.seedActivePlacement("remote-exec", worker.root);
  writePlacementEnvironmentFixture(
    worker.database,
    {
      ...worker.attachedEnvironment(),
      nodeDeviceId: "node-1",
      sharedHost: false,
      sshEndpoint: null,
    },
    { replaceBootstrapReceipt: true },
  );
  const entered = createDeferred();
  const release = createDeferred();
  const disconnected = createDeferred();
  const store = await createWorkerEnvironmentStore({ database: worker.database });
  const environment = store.get(worker.ENVIRONMENT_ID);
  assert(environment?.bootstrapReceipt);
  await store.renewCredential({
    environmentId: worker.ENVIRONMENT_ID,
    expectedOwnerEpoch: environment.ownerEpoch,
    credentialHash: hashWorkerCredential("finalization-reconnect-owner"),
    sessionId: worker.SESSION_ID,
    rpcSetVersion: 1,
    expiresAtMs: Date.now() + 3_600_000,
  });
  const {
    nodeRegistry,
    nodeWorkerSupervisorTransport: transport,
    closeHostStats,
  } = createNodeRegistryRuntime(() => new NodeRegistry());
  const nativeQuiescence = new NodeWorkerWorkspaceQuiescence();
  const sockets: ReturnType<typeof createGatewayWsTestSocket>[] = [];
  const connect = async () => {
    const socket = createGatewayWsTestSocket({ ping: true });
    sockets.push(socket);
    socket.ping?.mockImplementation((_data, _mask, callback) => callback?.());
    socket.terminate.mockImplementation(() => {
      socket.readyState = 3;
      socket.emit("close", 1006, Buffer.alloc(0));
    });
    const unregister = vi.fn((connId: string) => {
      const result = nodeRegistry.unregister(connId);
      disconnected.resolve();
      return result;
    });
    const context = {
      ...createGatewayWsTestRequestContext(),
      nodeRegistry: { get: nodeRegistry.get.bind(nodeRegistry), unregister },
    };
    handshake.pending.length = 0;
    attachGatewayWsForTest({
      attach: attachGatewayWsConnectionHandler,
      socket,
      options: { buildRequestContext: () => context as never },
    });
    await vi.dynamicImportSettled();
    const handler = handshake.pending.pop();
    assert(handler);
    handler.clearHandshakeTimer();
    const client = makeClient(handler.connId, "node-1", [], {
      clientId: "node-host",
      socket: socket as never,
    });
    client.connect.role = "node";
    handler.setHandshakeState("connected");
    assert(handler.setClient(client));
    socket.send.mockImplementation((data) => {
      const frame = JSON.parse(data.toString());
      if (frame.event !== "node.invoke.request") {
        return;
      }
      const { id, command, paramsJSON } = frame.payload;
      const input = JSON.parse(paramsJSON) as NodeWorkerWorkspaceExecInput;
      if (input.argv?.[0] === "verify-final") {
        entered.resolve();
        return;
      }
      const nodeScript = input.argv?.[0] === "node";
      void (async () => {
        try {
          const stdout = input.quiescence
            ? await nativeQuiescence.execute({
                input,
                workspaceDir: worker.root,
                env: { PATH: process.env.PATH, HOME: worker.root },
                retainWorkspace: () => () => {},
              })
            : nodeScript
              ? ""
              : "drained\n";
          nodeRegistry.handleInvokeResult({
            id,
            nodeId: "node-1",
            connId: client.connId,
            ok: true,
            payloadJSON:
              command === NODE_WORKER_ENVIRONMENT_STOP_COMMAND
                ? "null"
                : nodeSupport.workspaceCommandPayload(worker.root, { stdout }),
          });
        } catch (error) {
          nodeRegistry.handleInvokeResult({
            id,
            nodeId: "node-1",
            connId: client.connId,
            ok: false,
            error: {
              code: "INVALID_REQUEST",
              message: error instanceof Error ? error.message : String(error),
            },
          });
        }
      })();
    });
    registerNodeSession(nodeRegistry, client, { pairingGeneration: "generation-1" });
    updateNodeRunnerInventory({
      registry: nodeRegistry,
      nodeId: "node-1",
      connId: client.connId,
      declaration: {
        protocolFeatures: [NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE],
        workerHost: {
          enabled: true,
          capacity: { total: 2, available: 2 },
          environmentSession: 1,
          workspaceQuiescence: 1,
        },
      },
    });
    return socket;
  };
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  const socket = await connect();
  let reconciliations = 0;
  let verification: Promise<unknown> | undefined;
  let firstHandle: WorkerTunnelHandle | undefined;
  const tunnels = createNodeWorkerTunnelManager({
    gatewayDeviceId: "gateway-fixture",
    getEnvironment: store.get,
    listEnvironments: store.list,
    getTransport: () => transport,
    workspaceTransfer: nodeSupport.workspaceTransfer({
      closeAll: async () => {},
      prepareSync: async () => ({
        token: "fixture-transfer",
        snapshot: {
          root: worker.root,
          manifest: { version: 1, baseCommit: null, entries: [] },
          manifestRef: worker.MANIFEST_REF,
          rawManifest: "",
        },
      }),
    }),
  });
  tunnels.bindWorkspaceBindingResolver(async () => ({
    source: { kind: "local", path: worker.root },
    remoteWorkspaceDir: worker.root,
    manifestRef: worker.MANIFEST_REF,
  }));
  const service = createWorkerEnvironmentService({
    store,
    scheduler: createTestGatewayScheduler(),
    placementStore: createWorkerSessionPlacementGate(worker.placements),
    getConfig: () => ({}),
    resolveProvider: () => ({
      id: environment.providerId,
      supportedExecutionModes: ["remote-exec"],
      resolveAllocation: async () => ({ leaseId: environment.leaseId!, sharedHost: false }),
      provision: async () => {
        throw new Error("unexpected provision");
      },
      inspect: async () => ({ status: "active" }),
      destroy: async () => {},
    }),
    prepareInstallation: async () => ({
      ...environment.bootstrapReceipt!,
      install: "bundle",
      tarballBytes: 1,
      tarballSha256: "b".repeat(64),
      tarballPath: "/synthetic/bundle.tgz",
    }),
    bootstrapWorker: async () => {
      throw new Error("unexpected bootstrap");
    },
    createGatewayTools: async ({ prepareTools }) => prepareTools?.([]) ?? [],
    resolveSshIdentity: async () => ({ kind: "path", path: "/synthetic/key" }),
    nodeTunnelManager: {
      ...tunnels,
      start: async (request) => {
        const handle = await tunnels.start(request);
        firstHandle ??= handle;
        return {
          ...handle,
          reconcileWorkspace: async (reconcileRequest) => {
            const reconciliation = await worker.reconcileUnchangedLocalWorkspace(reconcileRequest);
            if (++reconciliations !== 2) {
              return reconciliation;
            }
            return {
              ...reconciliation,
              verifyStable: async () => {
                verification = handle
                  .runWorkspaceCommand({ argv: ["verify-final"], transportRetry: "never" })
                  .catch((error: unknown) => error);
                await release.promise;
              },
            };
          },
        };
      },
    },
  });
  const workspaceOperations = createWorkerWorkspaceOperationCoordinator();
  const loadSessionRuntime = await worker.createWorkerTurnSessionRuntimeLoader();
  const barriers = createGatewayWorkerPlacementReclaimBarriers({
    placements: worker.placements,
    loadSessionRuntime,
    cancelSessionWork: async () => {},
    revokeSessionAuthority: () => {},
  });
  const harness = await createHarness(worker.database, worker.placements, {
    environmentService: service,
    workspacePath: worker.root,
    workspaceOperations,
    ...barriers,
    withPreparedRecovery: createWorkerWorkspaceRecoveryPreparer({
      loadSessionRuntime,
      getConfig: getRuntimeConfig,
    }),
  });
  const recovery = coordinateWorkerPlacementDispatch(harness.service, (_request, run) => run());
  const uninstallGuard = installWorkerPlacementReconcileGuard({
    placements: worker.placements,
    environments: service,
    dispatch: recovery,
    isStopping: () => false,
  });
  const redispatchRefused = new Error("fixture refuses provisioning a replacement worker");
  const redispatchPlacement = vi.fn<WorkerPlacementRedispatch>(async () => {
    throw redispatchRefused;
  });
  const provider = worker.createWorkerSessionTurnPlacementProvider({
    placements: worker.placements,
    environments: service,
    workspaceOperations,
    reconcileActivePlacement: (id) => recovery.reconcileActive(id),
    redispatchPlacement,
  });
  const uninstall = installSessionPlacementAdmissionProvider(provider);
  const firstInput = worker.turn("slow-finalization");
  const nextInput = worker.turn("next-message");
  let replies = 0;
  const runLocal = vi.fn(async () => {
    const text = `Reply ${++replies}`;
    await worker.appendWorkerReply(text, replies);
    return { payloads: [{ text }], meta: { durationMs: 1 } };
  });
  const execute = (input: typeof firstInput) =>
    provider.executeTurn({ ...worker.sessionTarget, runId: input.runId }, input, runLocal);
  let firstSettled = false;
  const first = execute(firstInput).finally(() => {
    firstSettled = true;
  });
  void first.catch((error: unknown) => entered.reject(error));
  try {
    await withinTest(entered.promise, signal);
    expect(firstSettled).toBe(false);
    expect(runLocal).toHaveBeenCalledOnce();
    const transcript = worker.readWorkerTurnTranscriptStorageRows();
    expect(JSON.stringify(transcript)).toContain("Reply 1");
    socket.emit("pong");
    await vi.advanceTimersByTimeAsync(50_000);
    await withinTest(disconnected.promise, signal);
    expect(socket.terminate).toHaveBeenCalledOnce();
    expect(await withinTest(verification!, signal)).toBeInstanceOf(Error);
    expect(tunnels.status(worker.ENVIRONMENT_ID)).toBe("stopped");
    assert(firstHandle);
    await expect(
      firstHandle.runWorkspaceCommand({ argv: ["old-owner"], transportRetry: "never" }),
    ).rejects.toThrow("authority closed");
    vi.useRealTimers();
    expect(await worker.placements.listPendingWorkspaceResultsAsync()).toEqual([
      expect.objectContaining({
        runId: firstInput.runId,
        workspaceAcceptedAtMs: null,
        recoveryRequestedAtMs: null,
      }),
    ]);
    expect(firstSettled).toBe(false);
    await connect();
    await recovery.reconcileActive(worker.ENVIRONMENT_ID);
    release.resolve();
    const outcome = await withinTest(
      first.then(
        (result) => result,
        (error: unknown) => error,
      ),
      signal,
    );
    expect(outcome).toBeInstanceOf(WorkerWorkspaceReconciliationError);
    expect((outcome as WorkerWorkspaceReconciliationError).cause).toBeInstanceOf(
      WorkerWorkspaceFinalFenceError,
    );
    expect((outcome as WorkerWorkspaceReconciliationError).cause).toMatchObject({
      reclaimDisposition: "preserve-result",
    });
    await withinTest(waitForSessionRunEnd(worker.SESSION_ID, null), signal);
    await recovery.reconcileActive(worker.ENVIRONMENT_ID);
    expect(await worker.placements.listPendingWorkspaceResultsAsync()).toEqual([]);
    const recovered = await worker.placements.getAsync(worker.SESSION_ID);
    expect(recovered).toMatchObject({
      state: "failed",
      activeOwnerEpoch: expect.any(Number),
      recoveryError: expect.any(String),
      turnClaim: null,
      workspaceBaseManifestRef: worker.MANIFEST_REF,
    });
    expect(worker.readWorkerTurnTranscriptStorageRows().slice(0, transcript.length)).toEqual(
      transcript,
    );
    await expect(execute(nextInput)).rejects.toBe(redispatchRefused);
    expect(redispatchPlacement).toHaveBeenCalledOnce();
    expect(redispatchPlacement).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: worker.SESSION_ID, state: "failed" }),
      expect.objectContaining({ assertCurrent: expect.any(Function) }),
    );
    expect(runLocal).toHaveBeenCalledOnce();
    await withinTest(waitForSessionRunEnd(worker.SESSION_ID, null), signal);
    expect(await worker.placements.listPendingWorkspaceResultsAsync()).toEqual([]);
  } finally {
    vi.useRealTimers();
    release.resolve();
    await Promise.allSettled([first]);
    await waitForSessionRunEnd(worker.SESSION_ID, null);
    uninstall();
    await uninstallGuard();
    firstInput.preparedRunAdmission.close();
    nextInput.preparedRunAdmission.close();
    await service.stop();
    await nativeQuiescence.close();
    for (const current of sockets) {
      current.emit("close", 1000, Buffer.alloc(0));
    }
    await closeHostStats();
  }
});
