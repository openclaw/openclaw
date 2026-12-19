import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import { createNativeModelOwnedRuntimeModel } from "./defaults.js";
import { assertModelSupportsChat } from "./failover/error.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
/**
 * Returns the structural model when the selected plugin harness lists this exact model itself.
 * Native rows carry no host transport, so host model resolution cannot materialize them.
 */
export function resolveNativeOwnedRuntimeModel(params: {
  catalog: Pick<ModelCatalogSnapshot, "entries" | "routeVariants"> | undefined;
  provider: string;
  modelId: string;
  runtimeId: string | undefined;
}): ProviderRuntimeModel | undefined {
  const { catalog, provider, modelId, runtimeId } = params;
  if (!catalog || !runtimeId || runtimeId === "openclaw") {
    return undefined;
  }
  const owned = (entry: ModelCatalogSnapshot["entries"][number]) =>
    entry.provider === provider && entry.id === modelId && entry.nativeRuntime === runtimeId;
  const row = catalog.entries.find(owned) ?? catalog.routeVariants.find(owned);
  if (!row) {
    return undefined;
  }
  assertModelSupportsChat(row.inference?.chat, { provider, model: modelId });
  return createNativeModelOwnedRuntimeModel({ provider, modelId });
}
