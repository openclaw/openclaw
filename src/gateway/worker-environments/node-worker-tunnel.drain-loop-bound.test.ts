import { describe, expect, it, vi } from "vitest";
import { NODE_WORKER_ENVIRONMENT_STOP_COMMAND as STOP } from "../../infra/node-commands.js";
import { NODE_WORKSPACE_DRAIN_COMMAND as DRAIN } from "../../worker/node-workspace-protocol.js";
import type { NodeWorkerSupervisorTransport } from "../node-registry-private.js";

// Count the exact marker the live journal flooded with: the node worker drain close step.
const nodeStopPhases: string[] = [];
const nodeDrainPhases: string[] = [];
vi.mock("../restart-trace.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../restart-trace.js")>();
  return {
    ...actual,
    measureGatewayCloseStep: (
      name: string,
      run: () => Promise<unknown> | unknown,
      metrics?: unknown,
    ) => {
      if (name === "shutdown.worker-environment.node-stop") {
        nodeStopPhases.push(name);
      }
      if (name === "shutdown.worker-environment.node-drain") {
        nodeDrainPhases.push(name);
      }
      return actual.measureGatewayCloseStep(name, run, metrics as never);
    },
  };
});

import {
  createManager as createTunnelManager,
  environment,
  startRequest,
  transport,
  workspaceReply,
  workspaceTransfer,
} from "./node-worker-tunnel.test-support.js";

function unStoppableTransport(
  onStop: () => void,
  onDrain?: () => void,
): NodeWorkerSupervisorTransport {
  const base = transport();
  return {
    ...base,
    invoke: async (request) => {
      if (request.command === STOP) {
        onStop();
        // S-484 shape: the node refuses the environment stop with a retryable transport code.
        return { ok: false, error: { code: "UNAVAILABLE" } };
      }
      const input = request.params as { argv?: string[] } | undefined;
      if (input?.argv?.[0] === DRAIN) {
        onDrain?.();
        return workspaceReply("/node/workspace", { stdout: "drained\n" });
      }
      return await base.invoke(request);
    },
  };
}

describe("node worker tunnel stop bound", () => {
  it("terminates the drain step instead of re-emitting it forever", async () => {
    nodeStopPhases.length = 0;
    const record = environment();
    let stopInvokes = 0;
    const nodeTransport = unStoppableTransport(() => {
      stopInvokes += 1;
    });
    const manager = createTunnelManager(record, {
      getTransport: () => nodeTransport,
      workspaceTransfer: workspaceTransfer(),
    });
    for (let i = 0; i < 20; i += 1) {
      await manager.stop(record.environmentId).catch(() => undefined);
    }
    // Before the bound every reconcile pass re-attempted the stop and re-emitted the close step
    // (measured 20 of 20 calls); afterwards the owner stops at its attempt bound.
    expect(stopInvokes).toBe(5);
    expect(nodeStopPhases.length).toBe(stopInvokes);
  });

  it("bounds stop and drain when probes recreate owners for the same durable environment", async () => {
    nodeStopPhases.length = 0;
    nodeDrainPhases.length = 0;
    const record = environment();
    let stopInvokes = 0;
    let drainInvokes = 0;
    const nodeTransport = unStoppableTransport(
      () => {
        stopInvokes += 1;
      },
      () => {
        drainInvokes += 1;
      },
    );
    const manager = createTunnelManager(record, {
      getTransport: () => nodeTransport,
      workspaceTransfer: workspaceTransfer(),
    });
    // Reconcile retires the durable owner first; each advisory disk probe then starts the same
    // epoch again, which previously built a fresh owner entry with a fresh attempt budget.
    await manager.stop(record.environmentId).catch(() => undefined);
    for (let i = 0; i < 10; i += 1) {
      await manager.start(startRequest()).catch(() => undefined);
    }
    expect(stopInvokes).toBe(5);
    expect(drainInvokes).toBe(5);
    expect(nodeStopPhases).toHaveLength(5);
    expect(nodeDrainPhases).toHaveLength(5);
  });
});
