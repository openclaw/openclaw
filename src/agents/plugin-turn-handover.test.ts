import { describe, expect, it, vi } from "vitest";
import { PluginInstance } from "../plugins/plugin-instance.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import {
  bindPluginRuntimeRefreshPending,
  checkPluginRuntimeRefreshPending,
  captureAgentPluginRuntimeRefresh,
  createAgentPluginRuntimeRefresh,
} from "./plugin-runtime-refresh.js";
import { captureTurnHandoverRequest } from "./plugin-turn-handover.js";
import { createRuntimePluginWork, retainRuntimePluginWork } from "./runtime-plugin-work.js";

function addPlugin(registry: PluginRegistry, id: string, turnHandover = false) {
  const record = createPluginRecord({ id });
  record.turnHandover = turnHandover || undefined;
  registry.plugins.push(record);
  return new PluginInstance(record.id, { record, registry });
}

function createRegistryWithInstance(id = "swap", turnHandover = false) {
  const registry = createEmptyPluginRegistry();
  return { registry, instance: addPlugin(registry, id, turnHandover) };
}

function createRetainedTurnControl(registry: PluginRegistry) {
  const refresh = createAgentPluginRuntimeRefresh();
  return refresh.run(() => {
    const captured = captureAgentPluginRuntimeRefresh();
    captured.bindConsumer(() => true);
    retainRuntimePluginWork([registry], "unknown", captureTurnHandoverRequest([registry]));
    return captured;
  });
}

const settle = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

describe("plugin turn handover", () => {
  it("preserves the legacy callback while host-bound settlement uses its private checkpoint", () => {
    const legacy = vi.fn(() => true);
    expect(checkPluginRuntimeRefreshPending(legacy, false)).toBe(true);
    expect(legacy).toHaveBeenCalledExactlyOnceWith();
    const refresh = createAgentPluginRuntimeRefresh();
    try {
      refresh.run(() => {
        const control = captureAgentPluginRuntimeRefresh();
        control.bindConsumer(() => true);
        control.request("reload", () => true);
        const pending = bindPluginRuntimeRefreshPending(control);
        expect(checkPluginRuntimeRefreshPending(pending, false)).toBe(false);
        expect(pending()).toBe(true);
        expect(control.continuesAfterAttempt()).toBe(true);
      });
    } finally {
      refresh.close();
    }
  });
  it("tells held work when a reload reserves its plugin, and stops after release", () => {
    const { registry, instance } = createRegistryWithInstance();
    const requested = vi.fn();
    const release = retainRuntimePluginWork([registry], "unknown", requested);

    const done = instance.reserveReplacement();
    expect(requested).toHaveBeenCalledWith("swap", expect.any(Function));
    done();
    release();
    instance.reserveReplacement()();
    expect(requested).toHaveBeenCalledOnce();
  });

  it("tells work retained while a reload is already pending", async () => {
    const { instance } = createRegistryWithInstance();
    instance.reserveReplacement();
    const requested = vi.fn();
    const work = createRuntimePluginWork("unknown", requested);
    work.retain(instance);

    await settle();
    expect(requested).toHaveBeenCalledWith("swap", expect.any(Function));
    requested.mock.calls[0]![1]();
    work.retain(instance);
    await settle();
    expect(requested).toHaveBeenCalledTimes(2);
    work.release();
  });

  it("releases only the work count of a hold that yields", () => {
    const { registry, instance } = createRegistryWithInstance();
    retainRuntimePluginWork([registry], "unknown", (_pluginId, yieldHold) => yieldHold());
    expect(instance.retainedWorkCount).toBe(1);

    instance.reserveReplacement();
    expect(instance.retainedWorkCount).toBe(0);
  });

  it("keeps holds on plugins that do not declare turn handover", async () => {
    const { registry, instance } = createRegistryWithInstance();
    retainRuntimePluginWork([registry], "unknown", captureTurnHandoverRequest([registry]));

    instance.reserveReplacement();
    await settle();
    expect(instance.retainedWorkCount).toBe(1);
  });

  it("yields a whole-run hold outside a turn", async () => {
    const { registry, instance } = createRegistryWithInstance("swap", true);
    retainRuntimePluginWork([registry], "unknown", captureTurnHandoverRequest([registry]));

    instance.reserveReplacement();
    await settle();
    expect(instance.retainedWorkCount).toBe(0);
  });

  it("keeps admitted turns on their generation when both reload modes are declared", async () => {
    const registry = createEmptyPluginRegistry();
    const record = createPluginRecord({
      id: "overlap",
      turnHandover: true,
      generationOverlap: true,
    });
    registry.plugins.push(record);
    const instance = new PluginInstance(record.id, { record, registry });
    const control = createRetainedTurnControl(registry);
    const outer = retainRuntimePluginWork(
      [registry],
      "unknown",
      captureTurnHandoverRequest([registry]),
    );
    const callable = instance.wrap(() => "old generation");
    const cancel = instance.reserveReplacement();
    try {
      await settle();
      expect(control.isRequested()).toBe(false);
      expect(instance.retainedWorkCount).toBe(2);
      expect(callable()).toBe("old generation");
    } finally {
      cancel();
      outer();
    }
  });

  it("keeps every hold when one reloaded plugin can't hand over", async () => {
    const { registry, instance: swap } = createRegistryWithInstance("swap", true);
    const pinned = addPlugin(registry, "pinned");
    const control = createRetainedTurnControl(registry);
    const outer = retainRuntimePluginWork(
      [registry],
      "unknown",
      captureTurnHandoverRequest([registry]),
    );

    swap.reserveReplacement();
    pinned.reserveReplacement();
    await settle();

    expect(control.isRequested()).toBe(false);
    expect(swap.retainedWorkCount).toBe(2);
    expect(pinned.retainedWorkCount).toBe(2);
    outer();
  });

  it("asks a turn to hand over at its next step while its admitted calls still run", async () => {
    const { registry, instance } = createRegistryWithInstance("swap", true);
    const control = createRetainedTurnControl(registry);

    instance.reserveReplacement();
    await settle();
    expect(control.isPending()).toBe(true);
    expect(control.requestSource()).toBe("reload");
    expect(instance.retainedWorkCount).toBe(1);
    expect(() => control.assertCurrent()).not.toThrow();
  });

  it("hands over an invoked instance absent from the turn's initial registry", async () => {
    const initial = createRegistryWithInstance("unused");
    const { registry, instance } = createRegistryWithInstance("foreign", true);
    const refresh = createAgentPluginRuntimeRefresh();
    const { control, release } = refresh.run(() => {
      const captured = captureAgentPluginRuntimeRefresh();
      captured.bindConsumer(() => true);
      const releaseWork = retainRuntimePluginWork(
        [registry],
        "prepared-generation-lease",
        captureTurnHandoverRequest([initial.registry], () => [instance]),
      );
      return { control: captured, release: releaseWork };
    });
    const cancel = instance.reserveReplacement();
    try {
      await settle();
      expect(control.isPending()).toBe(true);
      expect(instance.retainedWorkCount).toBe(1);
      expect(control.stopAtStep()).toBe(true);
    } finally {
      cancel();
      release();
      refresh.close();
    }
  });

  it("lets the run's own tool request win the refresh source", async () => {
    const { registry, instance } = createRegistryWithInstance("swap", true);
    const control = createRetainedTurnControl(registry);

    control.request();
    instance.reserveReplacement();
    await settle();
    expect(control.requestSource()).toBe("tool");
    expect(() => control.assertCurrent()).toThrow("Plugin runtime changed");
  });

  it("continues only a turn that actually stopped at a step boundary", async () => {
    const { registry, instance } = createRegistryWithInstance("swap", true);
    const control = createRetainedTurnControl(registry);

    instance.reserveReplacement();
    await settle();
    expect(control.continuesAfterAttempt()).toBe(false);
    expect(control.stopAtStep()).toBe(true);
    expect(control.continuesAfterAttempt()).toBe(true);
  });

  it.each(["before", "after"] as const)(
    "uses the last native step decision when the reservation is released %s that cutoff",
    async (order) => {
      const { registry, instance } = createRegistryWithInstance("swap", true);
      const control = createRetainedTurnControl(registry);
      const withdraw = instance.reserveReplacement();
      await settle();
      expect(control.stopAtStep()).toBe(true);
      if (order === "before") {
        withdraw();
      }
      expect(control.stopAtStep()).toBe(order === "after");
      if (order === "after") {
        withdraw();
      }
      expect(control.continuesAfterAttempt()).toBe(order === "after");
    },
  );

  it("does not drop an earlier replacement when a later request is cancelled", () => {
    const refresh = createAgentPluginRuntimeRefresh();
    try {
      refresh.run(() => {
        const control = captureAgentPluginRuntimeRefresh();
        control.bindConsumer(() => true);
        control.request("reload", () => true);
        control.request("reload", () => false);
        expect(control.stopAtStep()).toBe(true);
      });
    } finally {
      refresh.close();
    }
  });

  it("drops a handover whose reload was cancelled before the next step", async () => {
    const { registry, instance } = createRegistryWithInstance("swap", true);
    const control = createRetainedTurnControl(registry);

    const cancel = instance.reserveReplacement();
    await settle();
    cancel();
    expect(control.stopAtStep()).toBe(false);
    expect(control.isRequested()).toBe(false);
    expect(control.continuesAfterAttempt()).toBe(false);
  });
});
