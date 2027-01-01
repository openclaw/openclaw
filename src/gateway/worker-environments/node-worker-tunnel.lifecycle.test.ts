import path from "node:path";
import { setImmediate as nextImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
} from "../../../test/helpers/fixture-receipts.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { NODE_WORKER_ENVIRONMENT_STOP_COMMAND as STOP_ENVIRONMENT } from "../../infra/node-commands.js";
import { NodeWorkerWorkspaceRuntime } from "../../node-host/node-worker-workspace.js";
import { runWithProcessCleanupBudget } from "../../process/supervisor/cleanup-budget.js";
import { getProcessSupervisor } from "../../process/supervisor/index.js";
import { parseNodeWorkerEnvironmentStopInput } from "../../worker/node-supervisor-protocol.js";
import {
  NODE_WORKSPACE_DRAIN_COMMAND as DRAIN_WORKSPACE,
  parseNodeWorkerWorkspaceExecInput,
  type NodeWorkerWorkspaceExecInput,
} from "../../worker/node-workspace-protocol.js";
import type { NodeWorkerSupervisorTransport } from "../node-registry-private.js";
import { nodeWorkerGatewayNamespace } from "./node-worker-gateway-namespace.js";
import {
  createManager as createTunnelManager,
  environment,
  startRequest,
  transport,
  withWorkspaceDrain,
  workspaceTransfer,
  workspaceReply,
} from "./node-worker-tunnel.test-support.js";
import { drainNodeWorkerWorkspace } from "./node-worker-workspace-drain.js";
import { WorkerTunnelOwnerDisconnectedError } from "./tunnel-contract.js";

let record: ReturnType<typeof environment>;
let nodeTransport: NodeWorkerSupervisorTransport;
let transfer: ReturnType<typeof workspaceTransfer>;
beforeEach(() => {
  record = environment();
  nodeTransport = transport();
  transfer = workspaceTransfer();
});
function enableTransferCleanup() {
  transfer.closeAll = vi.fn(async () => {});
}
function createManager(overrides: Parameters<typeof createTunnelManager>[1] = {}) {
  return createTunnelManager(record, {
    getTransport: () => nodeTransport,
    workspaceTransfer: transfer,
    ...overrides,
  });
}
async function currentNodeHost() {
  const nodes = await nodeTransport.listCurrentNodes();
  nodeTransport.listCurrentNodes = async () => nodes;
  return nodes[0]!.workerHost;
}
async function expectPending(promise: Promise<unknown>) {
  const settled = vi.fn();
  void promise.then(settled, settled);
  await nextImmediate();
  expect(settled).not.toHaveBeenCalled();
}
const nullReply = { ok: true, payloadJSON: "null" };
const drainReply = () => workspaceReply("/node/workspace", { stdout: "drained\n" });

function workspaceTransport(
  workspace: NodeWorkerWorkspaceRuntime,
  onCommand: (request: Parameters<NodeWorkerSupervisorTransport["invoke"]>[0]) => void,
) {
  return {
    ...transport(),
    invoke: async (request) => {
      onCommand(request);
      if (request.command === STOP_ENVIRONMENT) {
        await workspace.processes.stopEnvironment(
          parseNodeWorkerEnvironmentStopInput(JSON.stringify(request.params)),
        );
        return nullReply;
      }
      const input = parseNodeWorkerWorkspaceExecInput(JSON.stringify(request.params));
      return { ok: true, payloadJSON: JSON.stringify(await workspace.exec(input, request.signal)) };
    },
  } satisfies NodeWorkerSupervisorTransport;
}

describe("node worker tunnel lifetime", () => {
  it.each([
    {
      code: "INVALID_REQUEST",
      disconnected: false,
      message: /^Node workspace drain failed \(INVALID_REQUEST\)$/,
    },
    {
      code: "TIMEOUT",
      disconnected: true,
      message: /\(TIMEOUT\); reconnect the session runner/,
    },
    {
      code: undefined,
      disconnected: true,
      message: /\(UNAVAILABLE\); reconnect the session runner/,
    },
  ])("classifies a failed workspace drain for $code", async ({ code, disconnected, message }) => {
    nodeTransport.invoke = async () => (code ? { ok: false, error: { code } } : { ok: false });
    const failure = await drainNodeWorkerWorkspace({
      gatewayNamespace: "gateway",
      environmentId: record.environmentId,
      ownerEpoch: record.ownerEpoch,
      sessionId: "session-1",
      timeoutMs: 1_000,
      isAuthorized: () => true,
      findNode: async () => ({
        transport: nodeTransport,
        node: (await nodeTransport.listCurrentNodes())[0]!,
      }),
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure instanceof WorkerTunnelOwnerDisconnectedError).toBe(disconnected);
    expect(failure).toMatchObject({ message: expect.stringMatching(message) });
  });

  it("joins supported workspace drain when the node cannot stop its environment", async ({
    signal,
  }) => {
    enableTransferCleanup();
    delete (await currentNodeHost()).environmentSession;
    const entered = createDeferred();
    const release = createDeferred();
    nodeTransport.invoke = async (request) => {
      const input = parseNodeWorkerWorkspaceExecInput(JSON.stringify(request.params));
      expect(input.argv).toEqual([DRAIN_WORKSPACE]);
      entered.resolve();
      await release.promise;
      return drainReply();
    };
    const manager = createManager();
    const stopping = manager.stopAll().catch((error: unknown) => error);
    try {
      expect(
        await withinTest(
          Promise.race([entered.promise.then(() => "drain"), stopping.then(() => "stopped")]),
          signal,
        ),
      ).toBe("drain");
      expect(transfer.close).not.toHaveBeenCalled();
      release.resolve();
      expect(await stopping).toMatchObject({ code: "node_runner_update_required" });
      expect(transfer.close).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      await stopping;
    }
  });

  it.each([3_000, 30_000])(
    "shares the %i ms shutdown budget across remote stop and drain without renewing it",
    async (budgetMs) => {
      const closeAll = vi.fn(async () => {});
      transfer.closeAll = closeAll;
      vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
      const stopEntered = createDeferred();
      const invoke = vi.fn<NodeWorkerSupervisorTransport["invoke"]>(async (request) => {
        const timeoutMs = request.timeoutMs;
        if (timeoutMs === undefined) {
          throw new Error("Expected bounded workspace cleanup");
        }
        if (request.command === STOP_ENVIRONMENT) {
          stopEntered.resolve();
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 1_000);
          });
          return nullReply;
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, timeoutMs);
        });
        return { ok: false, error: { code: "TIMEOUT", message: "Node is unavailable" } };
      });
      nodeTransport.invoke = invoke;
      const manager = createManager();
      const stopWithin = (ms: number) =>
        runWithProcessCleanupBudget({ deadline: performance.now() + ms, warn: vi.fn() }, () => {
          manager.beginClose();
          return manager.stopAll();
        });
      let stopped = false;
      const stopping = stopWithin(budgetMs).catch((error: unknown) => {
        stopped = true;
        return error;
      });
      try {
        await stopEntered.promise;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(invoke.mock.calls.map(([request]) => request.command)).toEqual([
          STOP_ENVIRONMENT,
          "worker.workspace.exec.v1",
        ]);
        const boundedMs = Math.min(5_000, budgetMs);
        await vi.advanceTimersByTimeAsync(boundedMs - 1_001);
        expect(stopped).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(stopped).toBe(true);
        expect(await stopping).toBeInstanceOf(WorkerTunnelOwnerDisconnectedError);
        expect(closeAll).toHaveBeenCalledOnce();
        await expect(stopWithin(30_000)).rejects.toBeInstanceOf(WorkerTunnelOwnerDisconnectedError);
        expect(invoke).toHaveBeenCalledTimes(2);
      } finally {
        await vi.advanceTimersByTimeAsync(60_000);
        await stopping;
        vi.useRealTimers();
      }
    },
  );

  it("keeps the original shutdown deadline after a failed cleanup attempt", async () => {
    enableTransferCleanup();
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const manager = createManager();
    const failure = new Error("Node cleanup failed before acknowledging stop");
    nodeTransport.invoke = withWorkspaceDrain(async () => {
      throw failure;
    });
    const entered = createDeferred();
    const release = createDeferred();
    let retry: Promise<unknown> | undefined;
    try {
      manager.beginClose();
      await expect(manager.stopAll()).rejects.toBe(failure);
      await vi.advanceTimersByTimeAsync(2_000);
      nodeTransport.invoke = withWorkspaceDrain(async () => {
        entered.resolve();
        await release.promise;
        return nullReply;
      });
      let stopped = false;
      retry = manager.stopAll().catch((error: unknown) => {
        stopped = true;
        return error;
      });
      await entered.promise;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(stopped).toBe(true);
      expect(await retry).toBeInstanceOf(WorkerTunnelOwnerDisconnectedError);
    } finally {
      release.resolve();
      await retry;
      vi.useRealTimers();
    }
  });

  it("closes remote-exec workspaces without requiring an embedded worker lifetime command", async () => {
    record.profileSnapshot = { ...record.profileSnapshot, executionMode: "remote-exec" };
    delete (await currentNodeHost()).environmentSession;
    const invoke = vi.fn<NodeWorkerSupervisorTransport["invoke"]>();
    nodeTransport.invoke = withWorkspaceDrain(invoke);
    const manager = createManager();
    const handle = await manager.start({ ...startRequest(), executionMode: "remote-exec" });
    record.profileSnapshot = { ...record.profileSnapshot, executionMode: "worker-turn" };
    await handle.stop();
    expect(invoke).not.toHaveBeenCalled();
    expect(transfer.close).toHaveBeenCalledExactlyOnceWith(record.environmentId);
  });

  it("reuses only an exact binding and stops the prior owner before exposing its replacement", async () => {
    const stopped = createDeferred();
    const invoke = vi.fn<NodeWorkerSupervisorTransport["invoke"]>(async (request) => {
      expect(request.isDispatchAuthorized()).toBe(true);
      await stopped.promise;
      return nullReply;
    });
    nodeTransport.invoke = withWorkspaceDrain(invoke);
    const manager = createManager();
    const first = await manager.start(startRequest());
    await expect(manager.start(startRequest())).resolves.toBe(first);
    await expect(manager.start({ ...startRequest(), sessionId: "session-other" })).rejects.toThrow(
      "binding changed",
    );
    await expect(
      manager.start({ ...startRequest(), executionMode: "remote-exec" }),
    ).rejects.toThrow("binding changed");
    record.ownerEpoch = 3;
    const replacing = manager.start({ ...startRequest(), ownerEpoch: 3 });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    expect(manager.status(record.environmentId)).toBe("connecting");
    expect(invoke.mock.calls[0]?.[0]).toMatchObject({
      command: STOP_ENVIRONMENT,
      params: { environmentId: record.environmentId, sessionId: "session-1", ownerEpoch: 2 },
    });
    stopped.resolve();
    await replacing;
    expect(invoke.mock.calls[0]?.[0].isDispatchAuthorized()).toBe(false);

    await manager.stop(record.environmentId, 2);
    expect(invoke).toHaveBeenCalledOnce();
    expect(manager.status(record.environmentId)).toBe("connected");
    await manager.stop(record.environmentId, 3);
    expect(invoke.mock.calls[1]?.[0].params).toMatchObject({ ownerEpoch: 3 });
  });

  it.each(["stop", "stopAll"] as const)(
    "%s recovers exact durable owners after restart and retries an unconfirmed stop",
    async (operation) => {
      enableTransferCleanup();
      record.bootstrapReceipt = null;
      const invoke = vi
        .fn<NodeWorkerSupervisorTransport["invoke"]>()
        .mockResolvedValueOnce({ ok: false, error: { code: "DISCONNECTED" } })
        .mockResolvedValue(nullReply);
      nodeTransport.invoke = withWorkspaceDrain(invoke);
      const manager = createManager();
      const stop = () =>
        operation === "stop" ? manager.stop(record.environmentId, 2) : manager.stopAll();

      await expect(stop()).rejects.toThrow("DISCONNECTED");
      expect(invoke.mock.calls[0]?.[0].isDispatchAuthorized()).toBe(false);
      await stop();
      const owner = expect.objectContaining({
        environmentId: record.environmentId,
        sessionId: "session-1",
        ownerEpoch: 2,
      });
      expect(invoke.mock.calls.map(([request]) => request.params)).toEqual([owner, owner]);
    },
  );

  it.each(["worker-turn", "remote-exec"] as const)(
    "fences an unconfirmed workspace command until its %s owner drains after reconnect",
    async (executionMode) => {
      record.profileSnapshot = { ...record.profileSnapshot, executionMode };
      const nodes = await nodeTransport.listCurrentNodes();
      let connected = true;
      let holdDrain = false;
      const draining = createDeferred();
      const releaseDrain = createDeferred();
      nodeTransport.listCurrentNodes = async () => (connected ? nodes : []);
      nodeTransport.invoke = async (request) => {
        if (request.command === STOP_ENVIRONMENT) {
          return nullReply;
        }
        const input = request.params as NodeWorkerWorkspaceExecInput;
        if (input.argv[0] === DRAIN_WORKSPACE) {
          if (holdDrain) {
            draining.resolve();
            await releaseDrain.promise;
          }
          return drainReply();
        }
        request.onDispatchReady?.("workspace-invoke");
        connected = false;
        return { ok: false, error: { code: "TIMEOUT" } };
      };
      transfer.prepareRepository = vi.fn(async () => {});
      const manager = createManager();
      manager.bindWorkspaceBindingResolver(async () => ({
        source: {
          kind: "repository",
          baseCommit: "a".repeat(40),
          baseManifestRef: `sha256:${"b".repeat(64)}`,
        },
        manifestRef: `sha256:${"b".repeat(64)}`,
        remoteWorkspaceDir: "/node/workspace",
      }));
      const request = { ...startRequest(), executionMode };
      const first = await manager.start(request);
      await expect(
        first.runWorkspaceCommand({ argv: ["write-command"], transportRetry: "never" }),
      ).rejects.toThrow("The device supervisor is unavailable");
      expect(manager.status(record.environmentId)).toBe("stopped");
      await expect(
        first.runWorkspaceCommand({ argv: ["write-command"], transportRetry: "never" }),
      ).rejects.toThrow("authority closed");

      connected = true;
      holdDrain = true;
      const replacing = manager.start(request);
      await draining.promise;
      try {
        await expectPending(replacing);
      } finally {
        releaseDrain.resolve();
      }
      await replacing;
      expect(manager.status(record.environmentId)).toBe("connected");
      await manager.stop(record.environmentId);
    },
  );
});

describe("attached app process lifetime", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it("stops a retained foreground process before joining its workspace queue", async ({
    signal,
  }) => {
    enableTransferCleanup();
    const root = tempDirs.make("retained-workspace-shutdown-");
    const pending: Promise<unknown>[] = [];
    // Stop the workspace, then close its receipt channel before joining both operations.
    // The stack still runs every step and preserves separate shutdown failures.
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      await Promise.allSettled(pending);
    });
    const receipts = await openFixtureReceiptChannel();
    cleanup.defer(() => receipts.close());
    const workspace = new NodeWorkerWorkspaceRuntime({
      root,
      env: { PATH: path.dirname(process.execPath), HOME: root, NODE_DISABLE_COMPILE_CACHE: "1" },
    });
    cleanup.defer(() => workspace.processes.close());
    const identity = {
      gatewayNamespace: nodeWorkerGatewayNamespace("gateway-device-1"),
      environmentId: record.environmentId,
      sessionId: "session-1",
      generation: record.ownerEpoch,
    };
    const drainReached = createDeferred();
    nodeTransport = workspaceTransport(workspace, (request) => {
      if (
        request.command !== STOP_ENVIRONMENT &&
        parseNodeWorkerWorkspaceExecInput(JSON.stringify(request.params)).argv[0] ===
          DRAIN_WORKSPACE
      ) {
        drainReached.resolve();
      }
    });
    const manager = createManager();
    const script = `${fixtureReceiptClientSource(receipts.endpoint)}\nsendReceipt(${JSON.stringify(root)}, "ready"); await awaitRelease(${JSON.stringify(root)}, "finish");`;
    let foreground: ReturnType<typeof workspace.exec>;
    {
      using spawned = vi.spyOn(getProcessSupervisor(), "spawn");
      foreground = workspace.exec({
        ...identity,
        nativeProcessOwner: true,
        argv: [path.basename(process.execPath), "--input-type=module", "-e", script],
      });
      pending.push(foreground);
      await withinTest(
        awaitGateBeforeSettlement(
          receipts.waitFor(root, "ready"),
          foreground,
          "Foreground process exited before sending its receipt",
        ),
        signal,
      );
      // The child's socket can beat the supervisor's startup acknowledgement. Stopping
      // during construction exercises startup cancellation instead of retained shutdown.
      const index = spawned.mock.calls.findIndex(
        ([input]) => input.mode === "child" && input.argv.includes(script),
      );
      const launch = spawned.mock.results[index];
      if (launch?.type !== "return") {
        throw new Error("Missing supervised launch for the foreground fixture");
      }
      const run = await withinTest(launch.value, signal);
      expect(run.activity.resultSettled).toBe(false);
    }
    const first = Promise.race([
      foreground.then(() => "foreground"),
      drainReached.promise.then(() => "drain"),
    ]);
    const stopping = manager.stopAll();
    pending.push(stopping);
    await Promise.all([
      expect(withinTest(first, signal)).resolves.toBe("foreground"),
      withinTest(stopping, signal),
    ]);
    expect(await foreground).toMatchObject({ killed: true, termination: "signal" });
  });

  it("preserves attached app processes through Gateway shutdown and same-epoch reconnect", async () => {
    enableTransferCleanup();
    const root = tempDirs.make("attached-workspace-reconnect-");
    const workspace = new NodeWorkerWorkspaceRuntime({
      root,
      env: { PATH: path.dirname(process.execPath), HOME: root, NODE_DISABLE_COMPILE_CACHE: "1" },
    });
    record.sharedHost = false;
    record.attachedSessionIds = [];
    record.profileSnapshot = { ...record.profileSnapshot, executionMode: "worker-turn" };
    const binding = {
      environmentId: record.environmentId,
      ownerEpoch: record.ownerEpoch,
      sessionId: "conversation-1",
      sessionKey: "agent:main:conversation-1",
    };
    nodeTransport = workspaceTransport(workspace, (request) => {
      expect(request.isDispatchAuthorized()).toBe(true);
      request.onDispatchReady?.("attached-command");
    });
    const createAttachedManager = () => createManager();
    const managers = [createAttachedManager()];
    const app = [
      path.basename(process.execPath),
      "-e",
      'const s = require("node:http").createServer((_, r) => r.end("same app")); s.listen(0, "127.0.0.1", () => console.log("http://127.0.0.1:" + s.address().port));',
    ];
    const command = (
      manager: ReturnType<typeof createAttachedManager>,
      action: "start" | "status",
      processId: string,
    ) =>
      manager.runSessionCommand(binding, {
        argv: action === "start" ? app : ["openclaw-internal-workspace-process"],
        process: { action, processId },
        transportRetry: "never",
      });
    try {
      const first = managers[0]!;
      await command(first, "start", "first-app");
      let firstUrl = "";
      await vi.waitFor(async () => {
        firstUrl = (await command(first, "status", "first-app")).stdout.trim();
        expect(firstUrl).toMatch(/^http:\/\/127.0.0.1:\d+$/);
      });
      await first.stopAll();
      expect(await (await fetch(firstUrl)).text()).toBe("same app");
      const resumed = createAttachedManager();
      managers.push(resumed);
      expect((await command(resumed, "status", "first-app")).process?.state).toBe("running");
      await command(resumed, "start", "second-app");
      await vi.waitFor(async () =>
        expect((await command(resumed, "status", "second-app")).stdout.trim()).toMatch(
          /^http:\/\/127.0.0.1:\d+$/,
        ),
      );
      expect(record.ownerEpoch).toBe(binding.ownerEpoch);
      expect(record.profileSnapshot.executionMode).toBe("worker-turn");
      await resumed.stopAll();
      expect(await (await fetch(firstUrl)).text()).toBe("same app");
      await workspace.processes.stopEnvironment({
        ...binding,
        gatewayNamespace: nodeWorkerGatewayNamespace("gateway-device-1"),
      });
      await expect(fetch(firstUrl)).rejects.toThrow();
    } finally {
      await Promise.allSettled(managers.map((manager) => manager.stopAll()));
      await workspace.processes.close();
    }
  });
});
