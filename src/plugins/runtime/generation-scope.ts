import {
  runOutsidePluginMetadataSnapshotScope,
  createPluginMetadataSnapshotFrame,
} from "../current-plugin-metadata-snapshot.js";
import { runWithPluginExecutionFrame } from "../plugin-instance-invocation.js";
import type { PluginMetadataSnapshot } from "../plugin-metadata-snapshot.types.js";
import { createEmptyPluginRegistry } from "../registry-empty.js";
import type { PluginRegistry } from "../registry-types.js";
import { getPluginRuntimeExecutionFrame, PluginRuntimeExecutionFrame } from "./execution-frame.js";
import {
  runOutsidePluginRuntimeRegistryScope,
  createRegistryScope,
} from "./gateway-request-scope.js";
import { runOutsidePluginRuntimeGenerationRegistryScope } from "./generation-state.js";

export function withPluginRuntimeGenerationScope<T>(
  generation: {
    metadataSnapshot: PluginMetadataSnapshot;
    pluginRegistry?: PluginRegistry;
  },
  run: () => T,
): T {
  const pluginRegistry = generation.pluginRegistry ?? createEmptyPluginRegistry();
  const frame = createPluginMetadataSnapshotFrame(generation.metadataSnapshot, {
    trustConfigIdentity: true,
  });
  return runWithPluginExecutionFrame(
    new PluginRuntimeExecutionFrame(
      frame,
      createRegistryScope(
        pluginRegistry,
        getPluginRuntimeExecutionFrame(frame)?.gatewayScope,
        generation.metadataSnapshot.declaredProviderOwners,
      ),
      pluginRegistry,
    ),
    run,
  );
}

export function runOutsidePluginRuntimeGenerationScope<T>(run: () => T): T {
  return runOutsidePluginRuntimeGenerationRegistryScope(() =>
    runOutsidePluginMetadataSnapshotScope(() => runOutsidePluginRuntimeRegistryScope(run)),
  );
}
