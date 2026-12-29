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
) {
  const instances = new Set<PluginInstanceHandle>();
  const releases: PluginWorkRelease[] = [];
  const release: PluginWorkRelease = Object.assign(
    () => {
      releases.splice(0).forEach((close) => close());
      instances.clear();
    },
    {
      setCleanupState: (state: PluginRetainedReference["cleanupState"]) =>
        releases.forEach((close) => close.setCleanupState?.(state)),
    },
  );
  return {
    instances,
    release,
    retain(instance: PluginInstanceHandle) {
      if (instances.has(instance)) {
        return;
      }
      const close = instance.retainWork(reason, canHandOver);
      releases.push(close);
      instances.add(instance);
      if (onReplacementRequested) {
        releases.push(
          watchPluginReplacement(instance, () =>
            onReplacementRequested(instance.pluginId, () => {
              if (!instance.replacementPending) {
                return;
              }
              instances.delete(instance);
              close();
            }),
          ),
        );
      }
    },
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
