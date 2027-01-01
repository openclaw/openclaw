import { createSubsystemLogger } from "../logging/subsystem.js";
import type { PluginInstanceHandle } from "../plugins/plugin-instance-scope.js";
import { collectRegistryInvocationInstances } from "../plugins/plugin-invocation-scope.js";
import { readPluginReplacementOperation } from "../plugins/plugin-replacement-operation.js";
import { pluginHandsOverTurns } from "../plugins/plugin-turn-handover-eligibility.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { captureAgentPluginRuntimeRefresh } from "./plugin-runtime-refresh.js";

const log = createSubsystemLogger("agents/plugin-turn-handover");

function reservedPluginInstances(
  registries: readonly PluginRegistry[],
  instances?: () => Iterable<PluginInstanceHandle>,
): Set<PluginInstanceHandle> {
  const reserved = new Set<PluginInstanceHandle>();
  for (const instance of instances?.() ??
    registries.flatMap((registry) => [...collectRegistryInvocationInstances(registry)])) {
    if (instance.replacementPending) {
      reserved.add(instance);
    }
  }
  return reserved;
}

export function captureTurnHandoverRequest(
  registries: Iterable<PluginRegistry>,
  instances?: () => Iterable<PluginInstanceHandle>,
  canYield?: (instance: PluginInstanceHandle) => boolean,
): (pluginId: string, yieldHold: () => void) => void {
  const refresh = captureAgentPluginRuntimeRefresh();
  const held = [...registries];
  const yields: Array<() => void> = [];
  let scheduled = false;
  const handoverReady = () => {
    const reserved = [...reservedPluginInstances(held, instances)];
    return (
      reserved.length > 0 &&
      reserved.every((instance) => pluginHandsOverTurns(instance.owner?.record))
    );
  };
  const decide = () => {
    scheduled = false;
    const pendingYields = yields.splice(0);
    const reserved = [...reservedPluginInstances(held, instances)];
    const pinning = reserved.filter((instance) => !pluginHandsOverTurns(instance.owner?.record));
    if (!reserved.length || pinning.length) {
      if (pinning.length) {
        log.info(
          `reload of ${pinning.map(({ pluginId }) => pluginId).join(", ")} keeps running turns on their admitted generations`,
        );
      }
      return;
    }
    const plugins = reserved.map(({ pluginId }) => pluginId).join(", ");
    if (!refresh.isOwned()) {
      log.info(`plugin ${plugins} reload requested; whole-run hold yields to the reload`);
      pendingYields.forEach((yieldHold) => yieldHold());
      return;
    }
    const yieldNow = canYield && reserved.every(canYield);
    if (
      !yieldNow &&
      reserved.some((instance) => readPluginReplacementOperation(instance)?.waitForUsedTurns)
    ) {
      log.info(`plugin ${plugins} reload waiting for the turn using it to finish`);
      return;
    }
    const requested = refresh.request(
      "reload",
      yieldNow
        ? () =>
            reserved.some(
              (instance) =>
                instance.replacementPending || instance.disposing || instance.owner?.revoked,
            )
        : handoverReady,
    );
    if (requested && yieldNow) {
      pendingYields.forEach((yieldHold) => yieldHold());
    }
    log.info(
      requested
        ? `plugin ${plugins} reload requested; waiting for the next safe step to hand over the turn`
        : `plugin ${plugins} reload requested; turn has no step that can hand over, so the reload waits for it`,
    );
  };
  return (_pluginId, yieldHold) => {
    yields.push(yieldHold);
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(decide);
    }
  };
}
