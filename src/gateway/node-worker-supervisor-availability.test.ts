import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import {
  NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE,
  type NodeWorkerHostDeclaration,
} from "../infra/node-runner-inventory.js";
import {
  createNodeRegistryRuntime,
  updateNodeRunnerInventory,
  waitForNodeWorkerSupervisor,
} from "./node-registry-private.js";
import { NodeRegistry } from "./node-registry.js";
import { createWorkerSupervisorNodeClient } from "./server-methods/nodes.runner-inventory.test-support.js";
import { createWorkerRuntimeRefreshWaiter } from "./server-worker-placement-runtime-refresh.js";
import type { WorkerEnvironmentService } from "./worker-environments/service.js";

describe("worker supervisor availability admission", () => {
  it("waits for the replacement connection to publish its worker protocol", async () => {
    const { nodeRegistry, nodeWorkerSupervisorTransport: transport } = createNodeRegistryRuntime(
      () => new NodeRegistry(),
    );
    const connect = (connId: string) => {
      nodeRegistry.register(createWorkerSupervisorNodeClient(connId), {
        pairingIdentity: "identity-a",
        pairingGeneration: "generation-a",
      });
      updateNodeRunnerInventory({
        registry: nodeRegistry,
        nodeId: "node-1",
        connId,
        declaration: {
          protocolFeatures: [NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE],
          workerHost: { enabled: true, capacity: { total: 1, available: 1 } },
        },
      });
    };
    connect("first");
    const controller = new AbortController();
    const waiting = transport.getCurrentNode("node-1", {
      afterConnId: "first",
      signal: controller.signal,
      assertCurrent: () => {},
    });
    try {
      nodeRegistry.unregister("first");
      connect("replacement");
      await expect(waiting).resolves.toMatchObject({ connId: "replacement" });
    } finally {
      controller.abort();
      nodeRegistry.unregister("replacement");
    }
  });
  it.each([
    { wait: "setup", ends: true },
    { wait: "other", ends: false },
  ])(
    "ends a $wait wait on a device that returns without session hosting: $ends",
    async ({ wait, ends }) => {
      const { nodeRegistry } = createNodeRegistryRuntime(() => new NodeRegistry());
      const controller = new AbortController();
      const publish = (workerHost: NodeWorkerHostDeclaration) =>
        updateNodeRunnerInventory({
          registry: nodeRegistry,
          nodeId: "node-1",
          connId: "back",
          declaration: {
            protocolFeatures: [NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE],
            workerHost,
          },
        });
      const waiter = createWorkerRuntimeRefreshWaiter({
        environments: {} as WorkerEnvironmentService,
        isStopping: () => false,
        hasCurrentRunner: () => false,
      });
      waiter.bind((nodeId, options) => waitForNodeWorkerSupervisor(nodeRegistry, nodeId, options));
      const options = { signal: controller.signal, assertCurrent: () => {} };
      const waiting =
        wait === "setup"
          ? waiter.waitForDevice("node-1", { ...options, sessionId: "session-1" })
          : waitForNodeWorkerSupervisor(nodeRegistry, "node-1", options);
      let settled = false;
      void waiting.then(
        () => (settled = true),
        () => (settled = true),
      );
      const turn = async () => {
        const next = createDeferred();
        setImmediate(() => next.resolve());
        await next.promise;
      };
      try {
        nodeRegistry.register(createWorkerSupervisorNodeClient("back"), {
          pairingIdentity: "identity-a",
          pairingGeneration: "generation-a",
        });
        await turn();
        expect(settled).toBe(false);
        publish({ enabled: false });
        await turn();
        expect(settled).toBe(ends);
        publish({ enabled: true, capacity: { total: 1, available: 1 } });
        await expect(waiting).resolves.toBeUndefined();
      } finally {
        controller.abort();
        nodeRegistry.unregister("back");
      }
    },
  );
  it.each(["reconnect", "reconnect-during-read", "cancelled", "incompatible"] as const)(
    "waits for a current worker supervisor proof: %s",
    async (scenario) => {
      const { nodeRegistry, nodeWorkerSupervisorTransport } = createNodeRegistryRuntime(
        () => new NodeRegistry(),
      );
      const controller = new AbortController();
      const firstRead = createDeferred();
      const connect = () => {
        nodeRegistry.register(createWorkerSupervisorNodeClient("reconnected"), {
          pairingIdentity: "identity-a",
          pairingGeneration: "generation-a",
        });
        updateNodeRunnerInventory({
          registry: nodeRegistry,
          nodeId: "node-1",
          connId: "reconnected",
          declaration:
            scenario === "incompatible"
              ? { protocolFeatures: ["node-worker-supervisor-v5"] }
              : {
                  protocolFeatures: [NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE],
                  workerHost: { enabled: true, capacity: { total: 1, available: 1 } },
                },
        });
      };
      vi.spyOn(nodeWorkerSupervisorTransport, "getCurrentNode").mockImplementationOnce(async () => {
        if (scenario === "reconnect-during-read") {
          connect();
        }
        firstRead.resolve();
        return undefined;
      });
      const waiting = waitForNodeWorkerSupervisor(nodeRegistry, "node-1", {
        signal: controller.signal,
        assertCurrent: () => {},
      });
      const result = waiting.then(
        () => "ready",
        (error: unknown) => error,
      );
      await firstRead.promise;
      if (scenario === "cancelled") {
        controller.abort(new Error("turn stopped"));
      } else if (scenario !== "reconnect-during-read") {
        connect();
      }
      if (scenario === "cancelled" || scenario === "incompatible") {
        expect(await result).toBeInstanceOf(Error);
      } else {
        expect(await result).toBe("ready");
        expect(nodeWorkerSupervisorTransport.hasCurrentRunner("node-1")).toBe(true);
      }
    },
  );
});
