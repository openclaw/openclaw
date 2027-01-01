import type { PluginInstanceHandle } from "../plugins/plugin-instance-scope.js";
import type {
  PluginRetainedReference,
  PluginRetentionReason,
  PluginWorkRelease,
} from "../plugins/plugin-instance.types.js";
import { collectRegistryInvocationInstances } from "../plugins/plugin-invocation-scope.js";
import { watchPluginReplacement } from "../plugins/plugin-replacement-watchers.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { hasRetainedPluginRuntimeCloseError } from "../plugins/runtime-close-error.js";

export function retainRuntimePluginWork(
  registries: Iterable<PluginRegistry>,
  reason: PluginRetentionReason = "unknown",
  onReplacementRequested?: (pluginId: string, yieldHold: () => void) => void,
): PluginWorkRelease {
  const work = createRuntimePluginWork(reason, onReplacementRequested);
  try {
    for (const registry of registries) {
      for (const instance of collectRegistryInvocationInstances(registry)) {
        work.retain(instance);
      }
    }
    return work.release;
  } catch (error) {
    work.release();
    throw error;
  }
}

export function createRuntimePluginWork(
  reason: PluginRetentionReason,
  onReplacementRequested?: (pluginId: string, yieldHold: () => void) => void,
  canHandOver = onReplacementRequested && (() => true),
  canYield?: (instance: PluginInstanceHandle) => boolean,
) {
  const holds = new Map<PluginInstanceHandle, PluginWorkRelease>();
  const watchers = new Map<PluginInstanceHandle, () => void>();
  const prepared = new Set<PluginInstanceHandle>();
  const release: PluginWorkRelease = Object.assign(
    () => {
      watchers.forEach((stop) => stop());
      watchers.clear();
      holds.forEach((close) => close());
      holds.clear();
      prepared.clear();
    },
    {
      setCleanupState: (state: PluginRetainedReference["cleanupState"]) =>
        holds.forEach((close) => close.setCleanupState?.(state)),
    },
  );
  function retain(instance: PluginInstanceHandle, deferred = false) {
    if (!deferred) {
      prepared.delete(instance);
    }
    if (holds.has(instance)) {
      return;
    }
    if (deferred) {
      prepared.add(instance);
    }
    const yieldable = canYield && (() => canYield(instance));
    holds.set(instance, instance.retainWork(reason, canHandOver, yieldable));
    if (!onReplacementRequested) {
      return;
    }
    watchers.get(instance)?.();
    watchers.set(
      instance,
      watchPluginReplacement(instance, () => {
        if (!instance.replacementPending) {
          if (prepared.has(instance) && !instance.disposing && !instance.owner?.revoked) {
            retain(instance, true);
          }
          return;
        }
        const close = holds.get(instance);
        if (close) {
          onReplacementRequested(instance.pluginId, () => {
            if (instance.replacementPending && holds.get(instance) === close) {
              holds.delete(instance);
              close();
            }
          });
        }
      }),
    );
  }
  return {
    get instances() {
      return holds.keys();
    },
    release,
    prepared,
    retain,
  };
}

export async function releaseRuntimePluginWork(
  release: (() => void | Promise<void>) | undefined,
  releaseWork: PluginWorkRelease,
): Promise<void> {
  releaseWork.setCleanupState?.("pending");
  try {
    await release?.();
  } catch (error) {
    if (!hasRetainedPluginRuntimeCloseError(error)) {
      releaseWork();
    } else {
      releaseWork.setCleanupState?.("failed");
    }
    throw error;
  }
  releaseWork();
}
