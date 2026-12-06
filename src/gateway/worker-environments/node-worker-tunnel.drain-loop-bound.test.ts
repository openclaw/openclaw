import { describe, expect, it, vi } from "vitest";
import { NODE_WORKER_ENVIRONMENT_STOP_COMMAND as STOP } from "../../infra/node-commands.js";
import type { NodeWorkerSupervisorTransport } from "../node-registry-private.js";

// Count the exact marker the live journal flooded with: the node worker drain close step.
const nodeStopPhases: string[] = [];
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
      return actual.measureGatewayCloseStep(name, run, metrics as never);
    },
  };
});

import {
  createManager as createTunnelManager,
  environment,
  transport,
  withWorkspaceDrain,
  workspaceTransfer,
} from "./node-worker-tunnel.test-support.js";

function unStoppableTransport(onStop: () => void): NodeWorkerSupervisorTransport {
  const base = transport();
  return {
    ...base,
    invoke: withWorkspaceDrain(async (request) => {
      if (request.command === STOP) {
        onStop();
        // S-484 shape: the node refuses the environment stop with a retryable transport code.
        return { ok: false, error: { code: "UNAVAILABLE" } };
      }
      return await base.invoke(request);
    }),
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
});
