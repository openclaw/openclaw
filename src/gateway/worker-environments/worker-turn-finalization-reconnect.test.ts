import assert from "node:assert/strict";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { installSessionPlacementAdmissionProvider } from "../../agents/session-placement-admission.js";
import { getRuntimeConfig } from "../../config/config.js";
import { NODE_WORKER_ENVIRONMENT_STOP_COMMAND } from "../../infra/node-commands.js";
import { NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE } from "../../infra/node-runner-inventory.js";
import { NodeWorkerWorkspaceQuiescence } from "../../node-host/node-worker-workspace-quiescence.js";
import { waitForSessionRunEnd } from "../../sessions/session-controller.native-runtime.js";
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
import { createNodeWorkerTunnelManager } from "./node-worker-tunnel.js";
import * as nodeSupport from "./node-worker-tunnel.test-support.js";
import { coordinateWorkerPlacementDispatch } from "./placement-dispatch-coordinator.js";
import { createHarness } from "./placement-dispatch-test-harness.js";
import { writePlacementEnvironmentFixture } from "./placement-test-fixtures.js";
import { createWorkerSessionPlacementGate } from "./placement-worker-gate.js";
import { createWorkerEnvironmentService } from "./service.js";
import { createWorkerEnvironmentStore } from "./store.js";
import type { WorkerTurnTunnelHandle } from "./tunnel-contract.js";
import * as worker from "./worker-turn-launcher.test-support.js";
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

it("settles a retained result after heartbeat timeout retires final verification's tunnel and the same node reconnects", async ({
  signal,
}) => {
  await worker.seedActivePlacement("worker-turn", worker.root);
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
  const cancelled = createDeferred();
  const disconnected = createDeferred();
  const store = await createWorkerEnvironmentStore({ database: worker.database });
  const environment = store.get(worker.ENVIRONMENT_ID);
  assert(environment?.bootstrapReceipt);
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
      void (async () => {
        try {
          const stdout = input.quiescence
            ? await nativeQuiescence.execute({
                input,
                workspaceDir: worker.root,
                env: { PATH: process.env.PATH, HOME: worker.root },
                retainWorkspace: () => () => {},
              })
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
  let launches = 0;
  let launchSignal: AbortSignal | undefined;
  let verification: Promise<unknown> | undefined;
  let firstHandle: WorkerTurnTunnelHandle | undefined;
  const tunnels = createNodeWorkerTunnelManager({
    gatewayDeviceId: "gateway-fixture",
    getEnvironment: store.get,
    listEnvironments: store.list,
    getTransport: () => transport,
    launchNodeWorker: vi.fn(),
    validateWorkerTurn: (claim) => worker.placements.validateTurnClaim(claim),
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
      supportedExecutionModes: ["worker-turn"],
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
          measureLaunchTurn: worker.measureLaunchTurn,
          readLaunchCapabilities: worker.readLaunchCapabilities,
          reconcileWorkspace: async (reconcileRequest) => {
            const reconciliation = await worker.reconcileUnchangedLocalWorkspace(reconcileRequest);
            if (launches !== 1 || verification) {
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
          launchTurn: async (launchRequest) => {
            launches++;
            launchSignal = launchRequest.signal;
            launchSignal?.addEventListener("abort", () => cancelled.resolve(), { once: true });
            launchRequest.onDispatchReady?.();
            return worker.acknowledgeCompletedWorkerTurn(
              launchRequest.turnClaim,
              await worker.appendWorkerReply(`Reply ${launches}`, launches),
            );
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
  const provider = worker.createWorkerSessionTurnPlacementProvider({
    placements: worker.placements,
    environments: service,
    workspaceOperations,
    reconcileActivePlacement: (id) => recovery.reconcileActive(id),
  });
  const uninstall = installSessionPlacementAdmissionProvider(provider);
  const firstInput = worker.turn("slow-finalization");
  const nextInput = worker.turn("next-message");
  const execute = (input: typeof firstInput) =>
    provider.executeTurn({ ...worker.sessionTarget, runId: input.runId }, input, async () => {
      throw new Error("unexpected local execution");
    });
  const first = execute(firstInput);
  void first.catch((error: unknown) => entered.reject(error));
  let expiry: Promise<unknown> | undefined;
  try {
    await withinTest(entered.promise, signal);
    await expect(withinTest(first, signal)).resolves.toMatchObject({
      payloads: [{ text: "Reply 1" }],
    });
    const transcript = worker.readWorkerTurnTranscriptStorageRows();
    const { getSessionControllerOperation } =
      await import("../../sessions/session-controller.state.js");
    const operation = getSessionControllerOperation(worker.SESSION_KEY);
    assert(operation);
    const deadline = operation.watchdog.snapshot().cleanupDeadlineAtMs;
    assert(deadline);
    const clock = vi.spyOn(Date, "now").mockReturnValue(deadline);
    try {
      expiry = operation.watchdog.tick(deadline);
      await awaitGateBeforeSettlement(
        cancelled.promise,
        expiry,
        "watchdog did not cancel the worker backend",
      );
      expect(launchSignal?.aborted).toBe(true);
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
      const pending = await worker.placements.listPendingWorkspaceResultsAsync();
      expect(pending).toEqual([
        expect.objectContaining({
          runId: firstInput.runId,
          workspaceAcceptedAtMs: null,
          recoveryRequestedAtMs: null,
        }),
      ]);
      await connect();
      await recovery.reconcileActive(worker.ENVIRONMENT_ID);
      release.resolve();
      await withinTest(waitForSessionRunEnd(worker.SESSION_ID, null), signal);
      await withinTest(expiry, signal);
    } finally {
      clock.mockRestore();
    }
    await recovery.reconcileActive(worker.ENVIRONMENT_ID);
    expect(await worker.placements.listPendingWorkspaceResultsAsync()).toEqual([]);
    expect(await worker.placements.getAsync(worker.SESSION_ID)).toMatchObject({
      turnClaim: null,
      workspaceBaseManifestRef: worker.MANIFEST_REF,
    });
    expect(worker.readWorkerTurnTranscriptStorageRows().slice(0, transcript.length)).toEqual(
      transcript,
    );
    await expect(execute(nextInput)).resolves.toMatchObject({ payloads: [{ text: "Reply 2" }] });
    await withinTest(waitForSessionRunEnd(worker.SESSION_ID, null), signal);
    await expect(
      recovery.reclaim({
        sessionId: worker.SESSION_ID,
        sessionKey: worker.SESSION_KEY,
        agentId: "main",
      }),
    ).resolves.toMatchObject({ state: "reclaimed", turnClaim: null });
    expect(await worker.placements.listPendingWorkspaceResultsAsync()).toEqual([]);
  } finally {
    vi.useRealTimers();
    release.resolve();
    await Promise.allSettled([first, expiry]);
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
