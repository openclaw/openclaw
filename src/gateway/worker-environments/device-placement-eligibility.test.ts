import { expect, it } from "vitest";
import { resolveDevicePlacementRuntimeSwitchError } from "./device-placement-eligibility.js";
import { bindDeviceWorkerAvailability } from "./device-provider.js";
import { createNodeWorkerBundleTestNode } from "./node-worker-bundle.test-support.js";
import { resolveWorkerPlacementCapabilities } from "./placement-capabilities.js";
import type { WorkerDevicePlacementRequirement } from "./service-contract.js";

const CODEX_COMMAND = "codex.exec-server.stdio.v1";
const CODEX_REQUIREMENT = { requiredNodeCommands: [CODEX_COMMAND], consumesWorkerSlot: true };

function environmentService() {
  const service = {};
  bindDeviceWorkerAvailability(service, async (deviceId) => ({
    available: true,
    node: {
      ...createNodeWorkerBundleTestNode(),
      nodeId: deviceId,
      workerHost: {
        enabled: true,
        capacity: { total: 1, available: 0 },
        sandboxExecIsolation: "filesystem",
      },
      commands: [],
    },
  }));
  return service;
}

const config = { gateway: { nodes: { commands: { allow: [CODEX_COMMAND] } } } };

it("checks the attached device before a runtime switch and ignores unchanged runtimes", async () => {
  const service = environmentService();
  const switchTo = (
    previousRuntimeId: string,
    runtimeId: string,
    requirement: WorkerDevicePlacementRequirement | undefined,
  ) =>
    resolveDevicePlacementRuntimeSwitchError({
      environment: { nodeDeviceId: "build-mac" },
      environmentService: service,
      previousRuntimeId,
      runtimeId,
      requirement,
      config,
      sessionLabel: "Session s",
    });

  await expect(
    switchTo("codex", "openclaw", resolveWorkerPlacementCapabilities("openclaw").devicePlacement),
  ).resolves.toContain("Session s can't switch to runtime openclaw on its current device");
  await expect(switchTo("openclaw", "codex", CODEX_REQUIREMENT)).resolves.toContain(
    "can't switch to runtime codex",
  );
  await expect(
    switchTo(
      "openclaw",
      "openclaw",
      resolveWorkerPlacementCapabilities("openclaw").devicePlacement,
    ),
  ).resolves.toBeUndefined();
  await expect(
    resolveDevicePlacementRuntimeSwitchError({
      environment: { nodeDeviceId: null },
      environmentService: service,
      previousRuntimeId: "codex",
      runtimeId: "openclaw",
      requirement: resolveWorkerPlacementCapabilities("openclaw").devicePlacement,
      config,
      sessionLabel: "Session s",
    }),
  ).resolves.toBeUndefined();
});
