import type {
  OpenKeyedStoreOptions,
  PluginStateKeyedStore,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import { captureMemoryMutationAuthority } from "./memory-mutation-authority.js";

export type MemoryCoreOpenKeyedStore = <T>(
  options: OpenKeyedStoreOptions,
) => PluginStateKeyedStore<T>;

const memoryState = createPluginRuntimeStore<MemoryCoreOpenKeyedStore>({
  key: "memory-core:workspace-state",
  errorMessage: "memory-core SQLite state store is not configured",
});

export const configureMemoryCoreState = memoryState.setRuntime;

export function openMemoryCoreStateStore<T>(
  options: OpenKeyedStoreOptions,
): PluginStateKeyedStore<T> {
  const store = memoryState.getRuntime()<T>(options);
  const assertCurrent = captureMemoryMutationAuthority();
  if (!assertCurrent) {
    return store;
  }
  if (!store.withCurrent) {
    throw new Error("Memory mutations require a host with action-bound SQLite stores");
  }
  return store.withCurrent({ assertCurrent });
}
