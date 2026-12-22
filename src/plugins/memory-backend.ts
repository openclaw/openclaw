import type { PluginKind } from "./plugin-kind.types.js";
import type { PluginRegistrationMode } from "./plugin-registration.types.js";
import { hasKind } from "./slots.js";

type MemoryBackendEntry = { enabled?: boolean; memoryBackend?: boolean } | undefined;
type MemoryBackendManifest = {
  id: string;
  kind?: PluginKind | PluginKind[];
  memoryBackends?: boolean;
};

export function slotOwnerRequestsMemoryBackends(
  manifests: readonly MemoryBackendManifest[],
  memorySlot: string | null | undefined,
): boolean {
  if (typeof memorySlot !== "string") {
    return false;
  }
  return manifests.some(
    (manifest) => manifest.id === memorySlot && manifest.memoryBackends === true,
  );
}

function wantsBackend(entry: MemoryBackendEntry, ownerRequestsBackends: boolean): boolean {
  if (entry?.enabled === false || entry?.memoryBackend === false) {
    return false;
  }
  return entry?.memoryBackend === true || ownerRequestsBackends;
}

export function isMemoryBackendRequested(
  entry: MemoryBackendEntry,
  memorySlot: string | null | undefined,
  pluginId: string,
  mode: PluginRegistrationMode,
  ownerRequestsBackends = false,
): boolean {
  return (
    wantsBackend(entry, ownerRequestsBackends) &&
    typeof memorySlot === "string" &&
    memorySlot !== pluginId &&
    (mode === "full" || mode === "discovery")
  );
}

export function resolveMemoryBackendPolicyIds(params: {
  ownerId: string;
  entries: Readonly<Record<string, MemoryBackendEntry>>;
  allow: readonly string[];
  deny: readonly string[];
  manifests: readonly MemoryBackendManifest[];
  normalizeId: (id: string) => string;
}): string[] {
  const ownerPolicyId = params.normalizeId(params.ownerId);
  const ownerRequestsBackends = params.manifests.some(
    (manifest) =>
      params.normalizeId(manifest.id) === ownerPolicyId && manifest.memoryBackends === true,
  );
  const candidates = new Set(Object.keys(params.entries).map(params.normalizeId));
  if (ownerRequestsBackends) {
    for (const manifest of params.manifests) {
      if (hasKind(manifest.kind, "memory")) {
        candidates.add(params.normalizeId(manifest.id));
      }
    }
  }
  return [...candidates].filter(
    (id) =>
      id !== ownerPolicyId &&
      !params.deny.includes(id) &&
      (params.allow.length === 0 || params.allow.includes(id)) &&
      wantsBackend(params.entries[id], ownerRequestsBackends),
  );
}
