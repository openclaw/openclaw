import type { PluginManifestRecord } from "./manifest-registry.js";
import { slotOwnerRequestsMemoryBackends } from "./memory-backend.js";
import type { PluginRecord } from "./registry.js";

export type PluginLoadLoopState = {
  seenIds: Map<string, PluginRecord["origin"]>;
  selectedMemoryPluginId: string | null;
  memorySlotMatched: boolean;
  memoryBackendsRequested: boolean;
  pluginLoadAttemptCount: number;
};

export function createPluginLoadLoopState(
  manifests: readonly PluginManifestRecord[],
  memorySlot: string | null | undefined,
): PluginLoadLoopState {
  return {
    seenIds: new Map(),
    selectedMemoryPluginId: null,
    memorySlotMatched: false,
    memoryBackendsRequested: slotOwnerRequestsMemoryBackends(manifests, memorySlot),
    pluginLoadAttemptCount: 0,
  };
}
