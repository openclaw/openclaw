import { setImmediate } from "node:timers/promises";
import {
  bindPluginRuntimeRefreshPending,
  captureAgentPluginRuntimeRefresh,
  createAgentPluginRuntimeRefresh,
} from "../../../agents/plugin-runtime-refresh.js";
import { captureTurnHandoverRequest } from "../../../agents/plugin-turn-handover.js";
import { createRuntimePluginWork } from "../../../agents/runtime-plugin-work.js";
import { PluginInstance } from "../../../plugins/plugin-instance.js";
import type { PluginReplacementOutcome } from "../../../plugins/plugin-replacement-operation.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import { createPluginRecord } from "../../../plugins/status.test-helpers.js";

export function createPluginReloadTurnFixture() {
  const registry = createEmptyPluginRegistry();
  const record = createPluginRecord({ id: "reload-fixture", turnHandover: true });
  registry.plugins.push(record);
  const instance = new PluginInstance(record.id, { record, registry });
  const blocker = Promise.withResolvers<void>();
  const call = instance.run(() => blocker.promise);
  const operation = Promise.withResolvers<PluginReplacementOutcome>();
  const turn = createAgentPluginRuntimeRefresh();
  const { control, work } = turn.run(() => {
    const captured = captureAgentPluginRuntimeRefresh();
    captured.bindConsumer(() => true);
    const retained = createRuntimePluginWork(
      "prepared-generation-lease",
      captureTurnHandoverRequest([registry], undefined, () => true),
      () => true,
    );
    retained.retain(instance);
    return { control: captured, work: retained };
  });
  let release: (() => void) | undefined;
  return {
    callbacks: {
      pluginRuntimeRefreshPending: bindPluginRuntimeRefreshPending(control, true),
      registerPluginRuntimeRefreshConsumer: control.bindConsumer,
    },
    async reserve() {
      release = instance.reserveReplacement({
        operationId: "pending-reload",
        settled: operation.promise,
      });
      await setImmediate();
      return {
        pending: control.isPending(),
        retained: instance.retainedWorkCount,
        calls: instance.ordinaryCallCount,
      };
    },
    requestToolRefresh: () => control.request("tool"),
    continuesAfterAttempt: control.continuesAfterAttempt,
    async [Symbol.asyncDispose]() {
      release?.();
      operation.resolve({ kind: "unchanged", committed: false, unavailablePluginIds: [] });
      blocker.resolve();
      await call;
      work.release();
      turn.close();
      await instance.dispose();
    },
  };
}
