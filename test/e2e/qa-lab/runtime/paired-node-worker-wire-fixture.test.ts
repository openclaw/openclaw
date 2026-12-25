import "../../../../src/test-utils/prepare-compiled-subprocesses.js";
import path from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { GatewayClient, type GatewayClientOptions } from "../../../../src/gateway/client.js";
import {
  NODE_RUNNER_INVENTORY_UPDATE_METHOD,
  parseNodeRunnerInventoryDeclaration,
  resolveNodeWorkerExecutionIssue,
} from "../../../../src/infra/node-runner-inventory.js";
import { createDeferred } from "../../../helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../helpers/temp-dir.js";
import {
  createPairedNodeWorkerHost,
  createWireWorkspaceSettlementWaiter,
} from "./paired-node-worker-wire-fixture.js";

const transport = vi.hoisted(() => {
  class TestGatewayClient {
    connected = true;
    request = vi.fn(async (_method: string, _params?: unknown) => ({}));
    constructor(readonly options: GatewayClientOptions) {
      clients.push(this);
    }
    hello() {
      this.options.onHelloOk?.({
        type: "hello-ok",
        protocol: 4,
        server: { version: "fixture", connId: "fixture" },
        features: { methods: [], events: [] },
        auth: { role: "node", scopes: [] },
        snapshot: {
          presence: [],
          health: {},
          stateVersion: { presence: 0, health: 0 },
          uptimeMs: 0,
        },
        policy: { maxPayload: 1_000_000, maxBufferedBytes: 1_000_000, tickIntervalMs: 30_000 },
      });
    }
    start = () => this.hello();
    stop() {
      this.connected = false;
      this.options.onClose?.(1000, "fixture stopped");
    }
    stopAndWait = async () => this.stop();
  }
  const clients: TestGatewayClient[] = [];
  return { GatewayClient: TestGatewayClient, clients };
});

vi.mock("../../../../src/gateway/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../src/gateway/client.js")>()),
  ...transport,
}));
vi.mock("../../../../src/infra/device-identity.js", () => ({
  loadOrCreateDeviceIdentity: () => ({ deviceId: "paired-fixture-node" }),
}));
vi.mock("../../../../src/node-host/invoke.js", () => ({ handleInvoke: vi.fn() }));
vi.mock("../../../../src/node-host/node-worker-bundle-installer.js", () => ({
  NodeWorkerBundleInstaller: vi.fn(),
}));
vi.mock("../../../../src/node-host/node-worker-workspace.js", () => ({
  NodeWorkerWorkspaceRuntime: vi.fn(),
}));
const nodeCleanup = vi.hoisted(() => ({
  closeSupervisor: vi.fn(async () => {}),
  closeState: vi.fn(async (_dir: string) => {}),
}));
vi.mock("../../../../src/node-host/node-worker-supervisor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../src/node-host/node-worker-supervisor.js")>()),
  createNodeWorkerSupervisor: () => ({
    initialize: async () => {},
    close: nodeCleanup.closeSupervisor,
  }),
}));
vi.mock("../../../../src/test-utils/database-cleanup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../src/test-utils/database-cleanup.js")>()),
  closeStateDatabaseInDirForTest: nodeCleanup.closeState,
}));

const review = vi.hoisted(() => ({
  steps: [] as { step: string; clients: number }[],
  clientCount: (): number => 0,
}));
vi.mock("../../../../src/node-host/startup-state-readiness.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../../src/node-host/startup-state-readiness.js")
  >()),
  ensureNodeHostStateReady: async () => {
    review.steps.push({ step: "credentials", clients: review.clientCount() });
  },
}));
vi.mock("../../../../src/node-host/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../src/node-host/config.js")>()),
  configureNodeHost: async () => {
    review.steps.push({ step: "config", clients: review.clientCount() });
  },
}));

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  beforeEach(({ onTestFinished: afterTest }) => afterTest(cleanup)),
);
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function workspace(reconciling?: boolean, manifestRef = "current") {
  return {
    session: {
      placement: {
        state: "active",
        workspaceResultReconciling: reconciling,
        workspaceBaseManifestRef: manifestRef,
      },
    },
  };
}

function settlementFixture() {
  const settlement = createWireWorkspaceSettlementWaiter();
  const controller = new AbortController();
  const outcomes = new Map<string, unknown>();
  const waits: Promise<unknown>[] = [];
  const client = { request: vi.fn() };
  onTestFinished(async () => {
    controller.abort();
    await Promise.all(waits);
  });
  return {
    ...settlement,
    controller,
    outcomes,
    client,
    async changed(this: void, payload: unknown) {
      settlement.onEvent({ event: "sessions.changed", payload });
      await vi.advanceTimersByTimeAsync(0);
    },
    observe(this: void, key: string, previousManifestRef?: string) {
      waits.push(
        settlement.wait(client, key, controller.signal, previousManifestRef).then(
          () => outcomes.set(key, "settled"),
          (error: unknown) => outcomes.set(key, error),
        ),
      );
    },
  };
}

async function createFixtureHost(commands: string[] = []) {
  nodeCleanup.closeState.mockReset();
  nodeCleanup.closeSupervisor.mockReset();
  review.steps.length = 0;
  const operator = new GatewayClient({});
  transport.clients.at(-1)!.request.mockResolvedValue({
    nodes: [
      {
        nodeId: "paired-fixture-node",
        approvalState: "approved",
        connected: true,
        paired: true,
        sessionHost: true,
        commands,
      },
    ],
  });
  const clientsBefore = transport.clients.length;
  review.clientCount = () => transport.clients.length - clientsBefore;
  const root = tempDirs.make("openclaw-paired-node-state-");
  const closePlugin = vi.fn(async () => {});
  const host = await createPairedNodeWorkerHost({
    gateway: {
      wsUrl: "ws://fixture.invalid",
      token: "fixture-token",
      runtimeEnv: { OPENCLAW_STATE_DIR: "gateway-fixture-state" },
    },
    operator,
    root,
    pluginRuntime: {
      manifest: { caps: [], commands },
      workerHostingEnabled: false,
      preparedWorkspacesEnabled: false,
      nativeInferenceEnabled: false,
      initialInventory: { skills: null, pluginTools: [] },
      start: () => ({
        invoke: async () => {},
        handleInput: () => {},
        cancel: () => {},
        setLocalMcpAllowed: () => {},
        cancelAll: async () => {},
        tryPauseForUpdate: async () => true,
        localAgentSessionConfig: () => undefined,
        resumeAfterUpdate: () => {},
        updateGatewayConnection: () => {},
        close: closePlugin,
      }),
    },
  });
  return { host, root, client: transport.clients.at(-1)!, closePlugin };
}

it.each([
  { commands: ["system.run"], prepared: ["credentials", "config"] },
  { commands: [], prepared: [] },
])("prepares state before the first connection for $commands", async ({ commands, prepared }) => {
  const { host } = await createFixtureHost(commands);
  onTestFinished(async () => await host.stop());
  expect(review.steps).toEqual(prepared.map((step) => ({ step, clients: 0 })));
  expect(review.clientCount()).toBeGreaterThan(0);
});

it.each(["transport", "database", "both"] as const)(
  "retires node state after owner shutdown and reports %s errors",
  async (failure) => {
    const { host, root, client, closePlugin } = await createFixtureHost();
    const transportError = new Error("transport stop failed");
    const databaseError = new Error("database close failed");
    if (failure !== "database") {
      vi.spyOn(client, "stopAndWait").mockImplementationOnce(async () => {
        client.stop();
        throw transportError;
      });
    }
    if (failure !== "transport") {
      nodeCleanup.closeState.mockRejectedValueOnce(databaseError);
    }

    const error: unknown = await host.stop().catch((cause: unknown) => cause);
    expect(nodeCleanup.closeState).toHaveBeenCalledExactlyOnceWith(path.join(root, "node-state"));
    expect(nodeCleanup.closeSupervisor).toHaveBeenCalledBefore(nodeCleanup.closeState);
    expect(closePlugin).toHaveBeenCalledBefore(nodeCleanup.closeState);
    if (failure === "both") {
      if (!(error instanceof AggregateError)) {
        throw new Error("expected both shutdown errors", { cause: error });
      }
      expect(error.errors).toHaveLength(2);
      expect(error.errors[0]).toBe(transportError);
      expect(error.errors[1]).toBe(databaseError);
    } else {
      expect(error).toBe(failure === "transport" ? transportError : databaseError);
    }
  },
);

it.each(["supervisor", "plugin"] as const)(
  "keeps node state until the %s can stop",
  async (owner) => {
    const { host, closePlugin } = await createFixtureHost();
    const failure = new Error("owner close failed");
    const failed = owner === "plugin" ? closePlugin : nodeCleanup.closeSupervisor;
    failed.mockRejectedValueOnce(failure);

    await expect(host.stop()).rejects.toBe(failure);
    expect(nodeCleanup.closeSupervisor).toHaveBeenCalledOnce();
    expect(closePlugin).toHaveBeenCalledOnce();
    expect(nodeCleanup.closeState).not.toHaveBeenCalled();

    await host.stop();
    expect(nodeCleanup.closeState).toHaveBeenCalledOnce();
  },
);

it("gates inventory on current hello, propagates failures, and retires removed nodes", async () => {
  const { host, root, client } = await createFixtureHost();
  onTestFinished(() => host.stop());
  expect(client.options.env?.OPENCLAW_STATE_DIR).toBe(path.join(root, "node-state"));
  expect(client.request).toHaveBeenCalledOnce();
  const inventory = parseNodeRunnerInventoryDeclaration(client.request.mock.calls[0]?.[1]);
  if (!inventory || !("workerHost" in inventory)) {
    throw new Error("paired worker fixture did not publish a worker host inventory");
  }
  expect(resolveNodeWorkerExecutionIssue(inventory.workerHost)).toBeUndefined();
  client.request.mockClear();
  client.options.onClose?.(1012, "Gateway replacement");
  expect(client.connected).toBe(true);
  const publication = host.publishInventory();
  await vi.advanceTimersByTimeAsync(0);
  expect(client.request).not.toHaveBeenCalled();

  client.hello();
  client.options.onClose?.(1012, "hello retired before publication");
  await vi.advanceTimersByTimeAsync(0);
  expect(client.request).not.toHaveBeenCalled();

  client.hello();
  await publication;
  expect(client.request).toHaveBeenCalledExactlyOnceWith(
    NODE_RUNNER_INVENTORY_UPDATE_METHOD,
    expect.objectContaining({ workerHost: expect.objectContaining({ enabled: true }) }),
  );

  const rejected = new Error("inventory rejected");
  client.request.mockRejectedValueOnce(rejected);
  await expect(host.publishInventory()).rejects.toBe(rejected);
  expect(client.request).toHaveBeenCalledTimes(2);

  const replacement = host.connect();
  await expect(host.publishInventory()).rejects.toThrow("disconnected");
  await replacement;
  const replacementClient = transport.clients.at(-1)!;
  expect(replacementClient).not.toBe(client);
  expect(client.request).toHaveBeenCalledTimes(2);
  expect(replacementClient.request).toHaveBeenCalledOnce();

  replacementClient.options.onClose?.(1012, "disconnect while waiting for hello");
  const pending = expect(host.publishInventory()).rejects.toThrow("disconnected");
  await host.disconnect();
  client.hello();
  replacementClient.hello();
  await pending;
  expect(client.request).toHaveBeenCalledTimes(2);
  expect(replacementClient.request).toHaveBeenCalledOnce();
  await expect(host.publishInventory()).rejects.toThrow("disconnected");

  for (const reason of ["device removed", "client invalidated: device-pair-removed"]) {
    await host.connect();
    const removedClient = transport.clients.at(-1)!;
    const stopRemoved = vi.spyOn(removedClient, "stop");
    removedClient.options.onClose?.(4001, reason);
    const removedPublication = host.publishInventory();
    removedClient.hello();
    await expect(removedPublication).rejects.toThrow("disconnected");
    expect(stopRemoved).toHaveBeenCalledOnce();
    expect(removedClient.request).toHaveBeenCalledOnce();
    await expect(host.publishInventory()).rejects.toThrow("disconnected");

    await host.connect();
    const reconnectedClient = transport.clients.at(-1)!;
    const stopReconnected = vi.spyOn(reconnectedClient, "stop");
    removedClient.options.onClose?.(4001, reason);
    removedClient.hello();
    await host.publishInventory();
    expect(stopReconnected).not.toHaveBeenCalled();
    expect(reconnectedClient.request).toHaveBeenCalledTimes(2);
    expect(removedClient.request).toHaveBeenCalledOnce();
  }
});

it("settles plugin requests during shutdown and dispatches recovery on the replacement runtime", async () => {
  const command = "fixture.plugin";
  const operator = new GatewayClient({});
  transport.clients.at(-1)!.request.mockResolvedValue({
    nodes: [
      {
        nodeId: "paired-fixture-node",
        commands: [command],
        approvalState: "approved",
        connected: true,
        paired: true,
        sessionHost: true,
      },
    ],
  });
  const runtime = () => ({
    invoke: vi.fn(async () => {}),
    handleInput: vi.fn(),
    cancel: vi.fn(),
    setLocalMcpAllowed: vi.fn(),
    cancelAll: vi.fn(async () => {}),
    tryPauseForUpdate: vi.fn(async () => true),
    localAgentSessionConfig: () => undefined,
    resumeAfterUpdate: vi.fn(),
    updateGatewayConnection: vi.fn(),
    close: vi.fn(async () => {}),
  });
  const first = runtime();
  const replacement = runtime();
  const entered = createDeferred();
  const resume = createDeferred();
  const closeEntered = createDeferred();
  const finishClose = createDeferred();
  const shutdownEntered = createDeferred();
  const finishShutdownInvoke = createDeferred();
  first.close.mockImplementationOnce(async () => {
    closeEntered.resolve();
    await finishClose.promise;
    throw new Error("fixture cleanup failed");
  });
  const afterInvoke = vi.fn(async () => {});
  nodeCleanup.closeSupervisor.mockClear();
  nodeCleanup.closeState.mockClear();
  const root = tempDirs.make("openclaw-paired-node-dispatch-");
  const stateDir = path.join(root, "dispatch-state");
  const host = await createPairedNodeWorkerHost({
    gateway: {
      wsUrl: "ws://fixture.invalid",
      token: "fixture-token",
      runtimeEnv: { OPENCLAW_STATE_DIR: "gateway-fixture-state" },
    },
    operator,
    root,
    workerEnv: { OPENCLAW_STATE_DIR: stateDir },
    pluginRuntime: {
      manifest: { caps: ["fixture"], commands: [command] },
      workerHostingEnabled: false,
      preparedWorkspacesEnabled: false,
      nativeInferenceEnabled: false,
      initialInventory: { skills: null, pluginTools: [] },
      start: vi.fn(() => replacement).mockReturnValueOnce(first),
    },
    beforeInvoke: async (frame) => {
      if (frame.id === "admitted") {
        entered.resolve();
        await resume.promise;
      }
      if (frame.id === "shutdown") {
        shutdownEntered.resolve();
        await finishShutdownInvoke.promise;
      }
    },
    afterInvoke,
  });
  onTestFinished(() => host.stop());
  const client = transport.clients.at(-1)!;
  const invoke = (id: string) => ({ id, nodeId: "paired-fixture-node", command });
  client.request.mockClear();
  client.options.onEvent?.({
    type: "event",
    event: "node.invoke.request",
    payload: invoke("admitted"),
  });
  await entered.promise;
  const stopping = host.stopPluginCommands();
  await closeEntered.promise;
  client.options.onEvent?.({
    type: "event",
    event: "node.invoke.request",
    payload: invoke("closing"),
  });
  resume.resolve();
  await host.waitForInvokes();
  expect(first.invoke).not.toHaveBeenCalled();
  finishClose.resolve();
  await expect(stopping).rejects.toThrow("fixture cleanup failed");

  client.options.onEvent?.({
    type: "event",
    event: "node.invoke.request",
    payload: invoke("unavailable"),
  });
  await host.waitForInvokes();
  expect(client.request).toHaveBeenCalledTimes(3);
  for (const id of ["admitted", "closing", "unavailable"]) {
    expect(client.request).toHaveBeenCalledWith("node.invoke.result", {
      id,
      nodeId: "paired-fixture-node",
      ok: false,
      error: { code: "UNAVAILABLE", message: "paired worker plugin runtime is unavailable" },
    });
  }
  expect(host.invokeErrors).toHaveLength(3);
  for (const error of host.invokeErrors) {
    expect(error).toMatchObject({ message: "paired worker plugin runtime is unavailable" });
  }
  expect(afterInvoke).not.toHaveBeenCalled();

  await host.connect();
  expect(first.close).toHaveBeenCalledTimes(2);
  transport.clients.at(-1)!.options.onEvent?.({
    type: "event",
    event: "node.invoke.request",
    payload: invoke("recovered"),
  });
  await host.waitForInvokes();
  expect(replacement.invoke).toHaveBeenCalledExactlyOnceWith(invoke("recovered"));
  expect(first.invoke).not.toHaveBeenCalled();
  expect(afterInvoke).toHaveBeenCalledTimes(1);

  expect(nodeCleanup.closeState).not.toHaveBeenCalled();
  const replacementClient = transport.clients.at(-1)!;
  replacementClient.request.mockClear();
  const delivered = vi.fn();
  replacementClient.request.mockImplementation(async (method, params) => {
    if (!replacementClient.connected) {
      throw new Error("Gateway connection closed");
    }
    delivered(method, params);
    return {};
  });
  replacementClient.options.onEvent?.({
    type: "event",
    event: "node.invoke.request",
    payload: invoke("shutdown"),
  });
  await shutdownEntered.promise;
  const shutdown = host.stop();
  finishShutdownInvoke.resolve();
  await shutdown;
  expect(nodeCleanup.closeState).toHaveBeenCalledExactlyOnceWith(stateDir);
  expect(nodeCleanup.closeSupervisor).toHaveBeenCalledBefore(nodeCleanup.closeState);
  expect(replacementClient.connected).toBe(false);
  expect(delivered).not.toHaveBeenCalled();
  expect(replacement.invoke).toHaveBeenCalledTimes(1);
  expect(replacement.close).toHaveBeenCalledOnce();
  expect(host.invokeErrors).toHaveLength(4);
  expect(afterInvoke).toHaveBeenCalledTimes(1);
});

it.each(["keyless", "keyed"] as const)("refreshes waits on %s notices", async (notice) => {
  const { outcomes, client, observe, changed, onEvent } = settlementFixture();
  const keys = ["agent:qa:workspace-a", "agent:qa:workspace-b"];
  const placements = new Map(keys.map((key) => [key, true]));
  client.request.mockImplementation(async (method: string, { key }: { key: string }) => {
    expect(method).toBe("sessions.describe");
    return workspace(placements.get(key));
  });
  keys.forEach((key) => observe(key));
  await vi.advanceTimersByTimeAsync(0);
  expect(outcomes.size).toBe(0);
  placements.set(keys[0]!, false);
  onEvent({ event: "chat", payload: {} });
  await changed(null);
  expect(outcomes.size).toBe(0);
  await changed(notice === "keyed" ? { sessionKey: keys[0] } : {});
  expect([...outcomes]).toEqual([[keys[0], "settled"]]);
  await changed({ session: { key: keys[1], ...workspace(false).session } });
  expect([...outcomes]).toEqual(keys.map((key) => [key, "settled"]));
});

it("waits for this turn's manifest before accepting a settled placement", async () => {
  const { outcomes, client, observe, changed } = settlementFixture();
  const key = "agent:qa:workspace-next-turn";
  client.request.mockResolvedValue(workspace(false, "before"));
  observe(key, "before");
  await vi.advanceTimersByTimeAsync(0);
  expect(outcomes.get(key)).toBeUndefined();
  await changed({ sessionKey: key, ...workspace(false, "before") });
  expect(outcomes.get(key)).toBeUndefined();
  await changed({ sessionKey: key, session: { placement: { state: "active" } } });
  expect(outcomes.get(key)).toBeUndefined();
  await changed({ sessionKey: key, ...workspace(true, "after") });
  expect(outcomes.get(key)).toBeUndefined();
  await changed({ sessionKey: key, ...workspace(false, "after") });
  expect(outcomes.get(key)).toBe("settled");
});

it.each(["initial", "refresh"] as const)("retires failed %s describes", async (failureAt) => {
  const settlement = settlementFixture();
  const { controller, outcomes, client, observe, changed } = settlement;
  const key = "agent:qa:workspace-error";
  const failure = new Error("synthetic describe failure");
  if (failureAt === "refresh") {
    client.request.mockResolvedValueOnce(workspace(true));
  }
  client.request.mockRejectedValue(failure);
  observe(key);
  await vi.advanceTimersByTimeAsync(0);
  if (failureAt === "refresh") {
    expect(outcomes.get(key)).toBeUndefined();
    await changed({});
  }
  expect(outcomes.get(key)).toBe(failure);
  client.request.mockResolvedValue(workspace());
  await expect(settlement.wait(client, key, controller.signal)).resolves.toBeUndefined();
});

it.each(["snapshot", "abort"] as const)("handles pending %s", async (completion) => {
  const { controller, outcomes, client, observe, onEvent } = settlementFixture();
  const key = "agent:qa:workspace-pending";
  const read = createDeferred<ReturnType<typeof workspace>>();
  client.request.mockReturnValue(read.promise);
  const stopped = new Error("synthetic test abort");
  observe(key);
  try {
    if (completion === "snapshot") {
      onEvent({
        event: "sessions.changed",
        payload: { sessionKey: key, ...workspace() },
      });
    } else {
      controller.abort(stopped);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(outcomes.get(key)).toBe(completion === "snapshot" ? "settled" : stopped);
  } finally {
    read.resolve(workspace(false));
    controller.abort(stopped);
  }
});
