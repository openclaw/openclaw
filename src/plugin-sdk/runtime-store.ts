import { getPluginInstanceRuntimeSlot } from "../plugins/plugin-instance-scope.js";
import { getNamedPluginRuntimeStoreSlot } from "./runtime-store-registry.js";
export type { PluginRuntime } from "../plugins/runtime/types.js";
type PluginRuntimeStoreKeyOptions = {
  key: string;
  errorMessage: string;
};
type PluginRuntimeStorePluginOptions = {
  pluginId: string;
  errorMessage: string;
};
type PluginRuntimeStoreOptions = PluginRuntimeStoreKeyOptions | PluginRuntimeStorePluginOptions;

function resolvePluginRuntimeStoreOptions(
  options: string | PluginRuntimeStoreOptions,
): PluginRuntimeStoreKeyOptions {
  if (typeof options === "string") {
    return { key: options, errorMessage: options };
  }
  if ("pluginId" in options) {
    const normalizedPluginId = options.pluginId.trim();
    if (!normalizedPluginId) {
      throw new Error("createPluginRuntimeStore: pluginId must not be empty");
    }
    return {
      key: `plugin-runtime:${normalizedPluginId}`,
      errorMessage: options.errorMessage,
    };
  }
  return options;
}

export function createPluginRuntimeStore<T>(errorMessage: string): {
  setRuntime: (next: T) => void;
  clearRuntime: () => void;
  tryGetRuntime: () => T | null;
  getRuntime: () => T;
};
export function createPluginRuntimeStore<T>(options: PluginRuntimeStoreOptions): {
  setRuntime: (next: T) => void;
  clearRuntime: () => void;
  tryGetRuntime: () => T | null;
  getRuntime: () => T;
};
export function createPluginRuntimeStore<T>(options: string | PluginRuntimeStoreOptions): {
  setRuntime: (next: T) => void;
  clearRuntime: () => void;
  tryGetRuntime: () => T | null;
  getRuntime: () => T;
} {
  const resolved = resolvePluginRuntimeStoreOptions(options);
  const defaultSlot =
    typeof options === "string" ? { runtime: null } : getNamedPluginRuntimeStoreSlot(resolved.key);
  const instanceKey = typeof options === "string" ? Symbol(resolved.key) : resolved.key;
  const resolveSlot = () => getPluginInstanceRuntimeSlot(instanceKey) ?? defaultSlot;

  return {
    setRuntime(next: T) {
      resolveSlot().runtime = next;
    },
    clearRuntime() {
      resolveSlot().runtime = null;
    },
    tryGetRuntime() {
      return (resolveSlot().runtime as T | null) ?? null;
    },
    getRuntime() {
      const slot = resolveSlot();
      if (slot.runtime == null) {
        throw new Error(resolved.errorMessage);
      }
      return slot.runtime as T;
    },
  };
}
