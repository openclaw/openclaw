import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { isPathInside } from "../infra/path-guards.js";
import { isPackageBundledPluginDirectory } from "./bundled-dir.js";
import { pluginCacheRealpathSync } from "./plugin-cache-files.js";
import { getPluginInstance, getPluginOriginalValue } from "./plugin-instance-scope.js";
import { getPluginLoadedEntry } from "./plugin-runtime-artifact-binding.js";
import { getPluginToolExecutorSource } from "./plugin-tool-execution.js";
import type { PluginRecord } from "./registry-types.js";

/** Bind the verifier from the host-distributed entry that owns this exact executor. */
export function bindPluginToolReadVerifier(
  record: PluginRecord | undefined,
  execute: object,
): ((toolCallId: string, result: object) => boolean) | undefined {
  const instance = record && getPluginInstance(record);
  if (!record || !instance) {
    return undefined;
  }
  const active = getPluginLoadedEntry(record);
  const root = active && pluginCacheRealpathSync(active.rootDir, true);
  const source = active && pluginCacheRealpathSync(active.source, true);
  const packageRoot = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  if (
    !active ||
    !packageRoot ||
    !root ||
    !source ||
    !isPackageBundledPluginDirectory({ packageRoot, rootDir: root }) ||
    !isPathInside(root, source) ||
    instance.hasModuleSource(active.source) === false
  ) {
    return undefined;
  }
  const verify = asOptionalRecord(instance.loadModule(active.source))?.verifyToolRead;
  if (typeof verify !== "function") {
    return undefined;
  }
  let original = execute;
  for (;;) {
    const parent =
      getPluginToolExecutorSource(original) ?? getPluginOriginalValue(original, instance);
    if (!parent) {
      break;
    }
    original = parent;
  }
  return (toolCallId, result) => verify({ execute: original, toolCallId, result }) === true;
}
