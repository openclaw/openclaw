import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentHarnessSupportContext } from "../../agents/harness/types.js";
import { PluginInstanceUnavailableError } from "../../plugins/plugin-instance-error.js";
import { getPluginInstance } from "../../plugins/plugin-instance-scope.js";
import {
  createOwnershipHarness,
  createOwnershipRegistry,
} from "../../plugins/registry-ownership.test-support.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { createPluginRuntime } from "../../plugins/runtime/index.js";
import {
  resolveWorkerPlacementCapabilities,
  resolveWorkerPlacementRuntimeChangeError,
} from "./placement-capabilities.js";

type CloudPlacement = NonNullable<Parameters<typeof createOwnershipHarness>[1]>["cloudPlacement"];

afterEach(() => {
  resetPluginRuntimeStateForTest();
});

// A serial replacement keeps the previous generation listed while it refuses fresh calls.
async function duringReplacement(cloudPlacement: CloudPlacement, check: () => void) {
  const { builder, createApi } = createOwnershipRegistry(createPluginRuntime());
  const { record, api } = createApi("placement-fixture");
  api.registerAgentHarness(createOwnershipHarness("placement-fixture", { cloudPlacement }));
  setActivePluginRegistry(builder.registry);
  const instance = getPluginInstance(record)!;
  const settleReplacement = instance.reserveReplacement();
  instance.quiesce();
  try {
    check();
    const support: AgentHarnessSupportContext = {
      provider: "openai",
      requestedRuntime: "placement-fixture",
    };
    expect(() => builder.registry.agentHarnesses[0]!.harness.supports(support)).toThrow(
      PluginInstanceUnavailableError,
    );
  } finally {
    settleReplacement();
    await instance.dispose();
  }
}

describe("resolveWorkerPlacementCapabilities", () => {
  it("reads declared placement while the owning plugin is being replaced", async () => {
    await duringReplacement(
      {
        mode: "remote-exec",
        devicePlacement: {
          requiredNodeCommands: ["system.run", "fs.read", "system.run"],
          consumesWorkerSlot: false,
        },
      },
      () =>
        expect(resolveWorkerPlacementCapabilities("placement-fixture")).toEqual({
          executionMode: "remote-exec",
          devicePlacement: {
            requiredNodeCommands: ["fs.read", "system.run"],
            consumesWorkerSlot: false,
          },
        }),
    );
  });

  it("does not run plugin placement getters while the plugin is being replaced", async () => {
    const getter = vi.fn(() => ({ requiredNodeCommands: [], consumesWorkerSlot: false }));
    await duringReplacement(
      Object.defineProperty({ mode: "remote-exec" as const }, "devicePlacement", {
        enumerable: true,
        get: getter,
      }),
      () =>
        expect(() => resolveWorkerPlacementCapabilities("placement-fixture")).toThrow(
          PluginInstanceUnavailableError,
        ),
    );
    expect(getter).not.toHaveBeenCalled();
  });
});

const placement = { executionMode: "remote-exec", state: "active" } as const;
const device = (inference?: "worker") => (inference ? { inference } : {});

it("refuses switching a worker-inference device placement to the OpenClaw runtime", () => {
  const openclaw = resolveWorkerPlacementCapabilities("openclaw");

  expect(
    resolveWorkerPlacementRuntimeChangeError(
      placement,
      openclaw,
      "Session s",
      false,
      device("worker"),
    ),
  ).toContain("worker-local inference, which OpenClaw runtimes don't support");
  expect(
    resolveWorkerPlacementRuntimeChangeError(placement, openclaw, "Session s", false, device()),
  ).toBeUndefined();
  expect(
    resolveWorkerPlacementRuntimeChangeError(
      placement,
      { executionMode: "remote-exec" },
      "Session s",
      false,
      device("worker"),
    ),
  ).toBeUndefined();
});
