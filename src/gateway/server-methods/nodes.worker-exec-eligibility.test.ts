import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import type { EnvironmentSummary } from "../../../packages/gateway-protocol/src/index.js";
import { registerAgentHarness } from "../../agents/harness/registry.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { readDevicePairingNodeSnapshot } from "../../infra/device-pairing-store-readonly.js";
import { NODE_RUNNER_UPDATE_REQUIRED_ISSUE } from "../../infra/node-runner-inventory.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { getActivePluginRegistry, setActivePluginRegistry } from "../../plugins/runtime.js";
import { createNodeRegistryRuntime } from "../node-registry-private.js";
import { NodeRegistry } from "../node-registry.js";
import { gatewayHandlerRequest } from "../request-frame.test-support.js";
import { createDevicePlacementAuthority } from "../worker-environments/device-placement-eligibility.js";
import { selectDevicePlacementCandidates } from "../worker-environments/device-placement-selector.js";
import {
  bindDeviceWorkerAvailability,
  createDeviceWorkerRuntime,
} from "../worker-environments/device-provider.js";
import { environmentsHandlers } from "./environments.js";
import { createDevicePairingNodeSnapshot, pairedNodeDevice } from "./environments.test-support.js";
import { nodeHandlers } from "./nodes.js";
import { createWorkerSupervisorNodeClient } from "./nodes.runner-inventory.test-support.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

vi.mock("../../infra/device-pairing-store-readonly.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/device-pairing-store-readonly.js")>()),
  readDevicePairingNodeSnapshot: vi.fn(),
}));

vi.mock("../../plugins/worker-profile-suggestions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/worker-profile-suggestions.js")>()),
  resolveSuggestedWorkerProfile: vi.fn(async () => undefined),
}));
vi.mock("../../infra/device-pairing-node-facts.js", () => ({
  updatePairedNodeSessionHost: vi.fn(async () => true),
}));

const CODEX_COMMAND = "codex.exec-server.stdio.v1";

it("scopes an outdated v6 host to OpenClaw and refreshes eligibility from current inventory", async () => {
  const previousRegistry = getActivePluginRegistry();
  setActivePluginRegistry(createEmptyPluginRegistry(), "node-exec-eligibility-test", "default");
  registerAgentHarness({
    id: "codex",
    label: "Codex",
    cloudPlacement: {
      mode: "remote-exec",
      devicePlacement: { requiredNodeCommands: [CODEX_COMMAND], consumesWorkerSlot: false },
    },
    supports: () => ({ supported: true }),
    runAttempt: async () => {
      throw new Error("inventory must not run the harness");
    },
  });
  const paired = pairedNodeDevice("node-1", { commands: [CODEX_COMMAND] });
  const snapshot = createDevicePairingNodeSnapshot([paired]);
  vi.mocked(readDevicePairingNodeSnapshot).mockResolvedValue(snapshot);
  const binding = expectDefined(snapshot.bindings.get("node-1"), "paired node binding");
  const runtime = createNodeRegistryRuntime(() => new NodeRegistry());
  const transport = runtime.nodeWorkerSupervisorTransport;
  const client = createWorkerSupervisorNodeClient();
  client.connect.commands = [CODEX_COMMAND];
  const register = () =>
    runtime.nodeRegistry.register(client, {
      pairingIdentity: binding.identity,
      pairingGeneration: binding.generation,
    });
  register();
  const config = { gateway: { nodes: { commands: { allow: [CODEX_COMMAND] } } } };
  setRuntimeConfigSnapshot(config);
  const context = {
    nodeRegistry: runtime.nodeRegistry,
    getRuntimeConfig: () => config,
    logGateway: { warn: vi.fn() },
  };
  const environmentService = {};
  const devices = createDeviceWorkerRuntime({ getPairedDevice: async () => paired });
  devices.bindNodeTransport(transport);
  bindDeviceWorkerAvailability(environmentService, devices.resolveAvailability);
  const isPlacementCurrent = createDevicePlacementAuthority(() => transport);
  const openclawRequirement = { requiredNodeCommands: [], consumesWorkerSlot: true };
  const codexRequirement = { requiredNodeCommands: [CODEX_COMMAND], consumesWorkerSlot: false };
  const eligible = { ok: true, candidates: [{ deviceId: "node-1", availableSlots: 2 }] };
  const publish = async (capturedExecPolicy = false) => {
    const respond = vi.fn();
    const method = "node.runnerInventory.update";
    await nodeHandlers[method]!({
      ...gatewayHandlerRequest(method, {
        protocolFeatures: ["node-worker-supervisor-v6"],
        workerHost: {
          enabled: true,
          capacity: { total: 2, available: 2 },
          ...(capturedExecPolicy ? { capturedExecPolicy: true } : {}),
          promptContext: 1,
        },
      }),
      client,
      respond,
      context,
    } as unknown as GatewayRequestHandlerOptions);
    expect(respond).toHaveBeenCalledWith(true, { nodeId: "node-1" }, undefined);
  };
  const inventory = async (runtimeId?: string) => {
    const respond = vi.fn();
    const method = "environments.list";
    await environmentsHandlers[method]!({
      ...gatewayHandlerRequest(method, runtimeId ? { runtimeId } : {}),
      client: { connect: { scopes: ["operator.write"] } },
      respond,
      context,
    } as unknown as GatewayRequestHandlerOptions);
    expect(respond).toHaveBeenCalledWith(true, expect.anything(), undefined);
    return (respond.mock.calls[0]![1] as { environments: EnvironmentSummary[] }).environments;
  };
  const node = async (runtimeId?: string) =>
    (await inventory(runtimeId)).find((row) => row.id === "node:node-1");
  const select = async (runtimeId: string) =>
    await selectDevicePlacementCandidates({
      environments: await inventory(runtimeId),
      nodeRegistry: runtime.nodeRegistry,
      environmentService,
      runtimeId,
      executionMode: runtimeId === "openclaw" ? "worker-turn" : "remote-exec",
      config,
      requirement: runtimeId === "openclaw" ? openclawRequirement : codexRequirement,
    });
  try {
    await publish();
    expect(await node("openclaw")).toMatchObject({
      status: "available",
      sessionHost: true,
      issues: [NODE_RUNNER_UPDATE_REQUIRED_ISSUE],
    });
    expect(await select("openclaw")).toMatchObject({
      ok: false,
      error: expect.stringContaining("run openclaw update, then reconnect"),
    });
    for (const runtimeId of [undefined, "codex"]) {
      expect(await node(runtimeId)).not.toHaveProperty("issues");
    }
    expect(await select("codex")).toEqual(eligible);
    expect(await node("codex")).toMatchObject({
      requiredNodeCommand: { command: CODEX_COMMAND, state: "invocable" },
    });

    await publish(true);
    const admitted = expectDefined(await transport.getCurrentNode("node-1"), "current node proof");
    const admittedRequirement = { requiredNodeCommands: [], consumesWorkerSlot: false };
    expect(isPlacementCurrent(admitted, admittedRequirement, "worker-turn")).toBe(true);
    expect(await node("openclaw")).not.toHaveProperty("issues");
    expect(await select("openclaw")).toEqual(eligible);
    await publish();
    expect(isPlacementCurrent(admitted, admittedRequirement, "worker-turn")).toBe(false);
    expect(transport.isCurrent(admitted, false, [CODEX_COMMAND])).toBe(true);
    expect(await select("openclaw")).toMatchObject({ ok: false });
    await publish(true);
    runtime.nodeRegistry.unregister(client.connId);
    client.connId = "replacement-connection";
    register();
    await publish();
    expect(await select("openclaw")).toMatchObject({ ok: false });
    expect(await select("codex")).toMatchObject({ ok: true });
  } finally {
    if (previousRegistry) {
      setActivePluginRegistry(previousRegistry, "node-exec-eligibility-test-restore", "default");
    }
    runtime.nodeRegistry.unregister(client.connId);
    clearRuntimeConfigSnapshot();
  }
});
