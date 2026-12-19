import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { NODE_WORKER_ENVIRONMENT_STOP_COMMAND } from "../../infra/node-commands.js";
import { NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE } from "../../infra/node-runner-inventory.js";
import type { NodeWorkerWorkspaceExecInput } from "../../worker/node-workspace-protocol.js";
import {
  createNodeRegistryRuntime,
  updateNodeRunnerInventory,
  waitForNodeWorkerSupervisor,
} from "../node-registry-private.js";
import { NodeRegistry } from "../node-registry.js";
import { makeClient, registerNodeSession } from "../node-registry.test-helpers.js";
import { createNodeWorkerTunnelManager } from "./node-worker-tunnel.js";
import * as nodeSupport from "./node-worker-tunnel.test-support.js";
import {
  createDispatchEnvironmentFixtures,
  MANIFEST_REF,
  REQUEST,
} from "./placement-dispatch-test-fixtures.js";
import { createHarness } from "./placement-dispatch-test-harness.js";
import { createWorkerSessionPlacementStore } from "./placement-store.js";
import { placementClaim } from "./placement-suite.test-support.js";
import { createWorkerSessionPlacementGate } from "./placement-worker-gate.js";
import * as support from "./service.test-support.js";

support.setupWorkerEnvironmentServiceSuite();

async function disconnectedWorker() {
  const { stateDb: database, store, root } = support.testState;
  const placements = createWorkerSessionPlacementStore({ database });
  const harness = await createHarness(database, placements, {
    workspacePath: root,
    reconcileChanged: false,
    reconcileCommitsManifest: false,
  });
  const environmentId = harness.ready.environmentId;
  const build = createDispatchEnvironmentFixtures().attached.bootstrapReceipt;
  support.testState.prepareInstallation = async () => ({ ...support.BUNDLE_ARTIFACT, ...build });
  const intent = await store.createIntent({
    environmentId,
    providerId: "fake",
    profileId: "development",
    profileSnapshot: { settings: { region: "test" }, executionMode: "remote-exec" },
    provisionOperationId: `provision:${environmentId}`,
  });
  await store.transition({ environmentId, from: intent.state, to: "provisioning" });
  await store.transition({
    environmentId,
    from: "provisioning",
    to: "bootstrapping",
    patch: {
      leaseId: `lease:${environmentId}`,
      sshEndpoint: support.SSH_ENDPOINT,
      sharedHost: false,
    },
  });
  await store.transition({
    environmentId,
    from: "bootstrapping",
    to: "ready",
    patch: {
      ...support.readyPatch(environmentId, { ...build, installKind: "bundle" }),
      nodeDeviceId: "node-1",
      sharedHost: false,
      sshEndpoint: null,
    },
  });
  const attached = await store.transition({
    environmentId,
    from: "ready",
    to: "attached",
    patch: support.attachedPatch(environmentId, REQUEST.sessionId),
  });
  const active = await harness.placements.seedActive(attached.ownerEpoch, "remote-exec");
  if (active.state !== "active") {
    throw new Error("Expected active placement");
  }
  harness.markEnvironmentOwnerEpoch(attached.ownerEpoch);
  const {
    nodeRegistry,
    nodeWorkerSupervisorTransport: transport,
    closeHostStats,
  } = createNodeRegistryRuntime(() => new NodeRegistry());
  const connect = (connId: string) => {
    const client = makeClient(connId, "node-1", [], { clientId: "node-host" });
    vi.spyOn(client.socket, "send").mockImplementation((data) => {
      const frame = JSON.parse(data.toString());
      if (frame.event !== "node.invoke.request") {
        return;
      }
      const { id, command, paramsJSON } = frame.payload;
      const input = JSON.parse(paramsJSON) as NodeWorkerWorkspaceExecInput;
      const stdout = input.quiescence
        ? `${input.quiescence.action === "acquire" ? "quiesced" : "renewed"} ${input.quiescence.nonce}`
        : input.argv?.[0]?.includes("drain")
          ? "drained\n"
          : "turn completed\n";
      queueMicrotask(() =>
        nodeRegistry.handleInvokeResult({
          id,
          nodeId: "node-1",
          connId,
          ok: true,
          payloadJSON:
            command === NODE_WORKER_ENVIRONMENT_STOP_COMMAND
              ? "null"
              : nodeSupport.workspaceCommandPayload(active.remoteWorkspaceDir, { stdout }),
        }),
      );
    });
    registerNodeSession(nodeRegistry, client, { pairingGeneration: "generation-1" });
    updateNodeRunnerInventory({
      registry: nodeRegistry,
      nodeId: "node-1",
      connId,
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
  };
  connect("conn-1");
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
          root,
          manifest: { version: 1, baseCommit: null, entries: [] },
          manifestRef: MANIFEST_REF,
          rawManifest: "",
        },
      }),
    }),
  });
  tunnels.bindWorkspaceBindingResolver(async () => ({
    source: { kind: "local", path: root },
    remoteWorkspaceDir: active.remoteWorkspaceDir,
    manifestRef: MANIFEST_REF,
  }));
  const inspecting = createDeferred();
  const inspect = vi.fn(async () => {
    inspecting.resolve();
    return { status: "active" as const };
  });
  const destroy = vi.fn(async () => {});
  const service = support.createService(
    support.createProvider({ supportedExecutionModes: ["remote-exec"], inspect, destroy }),
    {
      nodeTunnelManager: tunnels,
      placementStore: createWorkerSessionPlacementGate(placements),
      waitForRetainedNode: (id, options) => waitForNodeWorkerSupervisor(nodeRegistry, id, options),
    },
  );
  vi.mocked(harness.environments.get).mockImplementation(service.get);
  vi.mocked(harness.environments.startTunnel).mockImplementation(service.startTunnel);
  vi.mocked(harness.environments.destroy).mockImplementation(service.destroy);
  vi.spyOn(harness.environments, "reclaim").mockImplementation(service.reclaim);
  vi.mocked(harness.environments.recoverDisconnectedNode).mockImplementation(
    service.recoverDisconnectedNode,
  );
  vi.mocked(harness.environments.stopTunnel).mockImplementation(service.stopTunnel);
  const handle = await service.startTunnel({ environmentId, ownerEpoch: attached.ownerEpoch });
  const claim = await placements.claimTurn(placementClaim(active, "successful-turn"));
  await expect(
    handle.runWorkspaceCommand({ argv: ["printf", "turn completed\n"], transportRetry: "never" }),
  ).resolves.toMatchObject({
    code: 0,
    stdout: "turn completed\n",
  });
  await placements.releaseTurn(claim);
  const transcript = path.join(root, "session-transcript.jsonl");
  await fs.writeFile(transcript, '{"role":"assistant","content":"turn completed"}\n');
  nodeRegistry.unregister("conn-1");
  return {
    placements,
    harness,
    service,
    tunnels,
    environmentId,
    attached,
    transcript,
    inspect,
    inspecting,
    destroy,
    connect,
    closeHostStats,
  };
}

it("retires a disconnected cloud worker despite active inspection and releases reclaim custody", async () => {
  const f = await disconnectedWorker();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const reclaim = f.harness.service.reclaim(REQUEST).catch((error: unknown) => error);
  try {
    const phase = await Promise.race([
      reclaim.then(() => "finished"),
      f.inspecting.promise.then(() => "inspecting"),
    ]);
    expect(phase).toBe("inspecting");
    expect(f.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(44_999);
    expect(f.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await reclaim).toMatchObject({
      message:
        "The cloud worker did not reconnect and its lease was retired. Send another message to continue from the last saved workspace.",
    });
    expect(f.inspect).toHaveBeenCalledOnce();
    expect(f.destroy).toHaveBeenCalledOnce();
    expect(f.service.get(f.environmentId)?.state).toBe("failed");
    expect(f.placements.get(REQUEST.sessionId)).toMatchObject({ state: "failed", turnClaim: null });
    expect(await f.placements.listPendingWorkspaceResultsAsync()).toEqual([]);
    await expect(f.harness.service.reclaim(REQUEST)).resolves.toMatchObject({
      state: "local",
      turnClaim: null,
    });
    expect(await fs.readFile(f.transcript, "utf8")).toBe(
      '{"role":"assistant","content":"turn completed"}\n',
    );
  } finally {
    f.service.beginClose();
    vi.useRealTimers();
    await reclaim;
    await f.closeHostStats();
  }
});

it("keeps a cloud lease when its node reconnects within the shared window", async () => {
  const f = await disconnectedWorker();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const recovery = f.service.recoverDisconnectedNode(f.environmentId, f.attached.ownerEpoch);
  try {
    await f.inspecting.promise;
    await vi.advanceTimersByTimeAsync(30_000);
    f.connect("replacement");
    await expect(recovery).resolves.toBe("reconnected");
    expect(f.destroy).not.toHaveBeenCalled();
    expect(f.service.get(f.environmentId)?.state).toBe("attached");
  } finally {
    f.service.beginClose();
    vi.useRealTimers();
    await recovery.catch(() => {});
    await f.closeHostStats();
  }
});

it("does not retain reclaim custody when preparation fails before its callback", async () => {
  const f = await disconnectedWorker();
  const failure = new Error("workspace recovery preparation unavailable");
  const harness = await createHarness(support.testState.stateDb, f.placements, {
    workspacePath: support.testState.root,
    withPreparedRecovery: async () => {
      throw failure;
    },
  });
  vi.mocked(harness.environments.get).mockImplementation(f.service.get);
  try {
    await expect(harness.service.reclaim(REQUEST)).rejects.toBe(failure);
    const pending = await f.placements.listPendingWorkspaceResultsAsync();
    expect(f.placements.get(REQUEST.sessionId)?.turnClaim).toBeNull();
    expect(pending).toEqual([]);
  } finally {
    await f.closeHostStats();
  }
});
