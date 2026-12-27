import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import { createNativeModelOwnedRuntimeModel, resolveDefaultModelMaxTokens } from "./defaults.js";
import { assertModelSupportsChat } from "./failover/error.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";

export const nativeModelCatalogEntry = Symbol("nativeModelCatalogEntry");

function findNativeOwnedCatalogEntry(params: {
  catalog: Pick<ModelCatalogSnapshot, "entries" | "routeVariants"> | undefined;
  provider: string;
  modelId: string;
  runtimeId: string | undefined;
}) {
  const { catalog, provider, modelId, runtimeId } = params;
  if (!catalog || !runtimeId || runtimeId === "openclaw") {
    return undefined;
  }
  const owned = (entry: ModelCatalogSnapshot["entries"][number]) =>
    entry.provider === provider && entry.id === modelId && entry.nativeRuntime === runtimeId;
  return catalog.entries.find(owned) ?? catalog.routeVariants.find(owned);
}

export function resolveNativeOwnedRuntimeModel(
  params: Parameters<typeof findNativeOwnedCatalogEntry>[0],
): (ProviderRuntimeModel & { [nativeModelCatalogEntry]: ModelCatalogEntry }) | undefined {
  const { provider, modelId } = params;
  const entry = findNativeOwnedCatalogEntry(params);
  if (!entry) {
    return undefined;
  }
  // A native-owned row bypasses embedded resolution. Reject a declared
  // non-chat route here, before a miss could trigger host materialization.
  assertModelSupportsChat(entry.inference?.chat, { provider, model: modelId });
  const { contextWindowSource: _syntheticWindowSource, ...baseModel } =
    createNativeModelOwnedRuntimeModel({ provider, modelId });
  return {
    ...baseModel,
    [nativeModelCatalogEntry]: entry,
    name: entry.name,
    reasoning: entry.reasoning ?? baseModel.reasoning,
    input: entry.input?.filter((kind) => kind === "text" || kind === "image") ?? baseModel.input,
    contextWindow: entry.contextWindow ?? baseModel.contextWindow,
    ...(entry.contextWindow === undefined ? { contextWindowSource: "synthetic" as const } : {}),
    maxTokens: entry.contextWindow
      ? resolveDefaultModelMaxTokens(entry.contextWindow)
      : baseModel.maxTokens,
    ...(entry.contextTokens !== undefined ? { contextTokens: entry.contextTokens } : {}),
    ...(entry.contextWindows ? { contextWindows: entry.contextWindows } : {}),
    ...(entry.contextWindowDefault ? { contextWindowDefault: entry.contextWindowDefault } : {}),
    ...(entry.compat ? { compat: entry.compat } : {}),
    ...(entry.mediaInput ? { mediaInput: entry.mediaInput } : {}),
  };
}
