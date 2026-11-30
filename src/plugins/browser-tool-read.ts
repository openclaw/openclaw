import path from "node:path";
import { types } from "node:util";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { isPathInside } from "../infra/path-guards.js";
import { isPackageBundledPluginDirectory } from "./bundled-dir.js";
import { pluginCacheRealpathSync } from "./plugin-cache-files.js";
import { getPluginInstance, getPluginOriginalValue } from "./plugin-instance-scope.js";
import { getPluginLoadedEntry } from "./plugin-runtime-artifact-binding.js";
import type { PluginRecord } from "./registry-types.js";

/** The local browser records completed reads against its registered tool in its instance slot. */
export function getBrowserToolReadResults(
  record: PluginRecord | undefined,
  tool: object,
): WeakSet<object> | undefined {
  const instance = record && getPluginInstance(record);
  const byTool = instance?.slots.get("openclaw.browser.directToolReads")?.runtime;
  if (!record || !instance || !types.isWeakMap(byTool)) {
    return undefined;
  }
  const active = getPluginLoadedEntry(record);
  const root = active && pluginCacheRealpathSync(active.rootDir, true);
  const source = active && pluginCacheRealpathSync(active.source, true);
  const packageRoot = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  if (
    !packageRoot ||
    !root ||
    !source ||
    path.basename(root) !== "browser" ||
    !isPackageBundledPluginDirectory({ packageRoot, rootDir: root }) ||
    !isPathInside(root, source)
  ) {
    return undefined;
  }
  // The loader records the source of each registered tool view; a wrapper created by another tool has its own identity.
  for (
    let sourceTool: object | undefined = tool;
    sourceTool;
    sourceTool = getPluginOriginalValue(sourceTool, instance)
  ) {
    const reads: unknown = byTool.get(sourceTool);
    if (types.isWeakSet(reads)) {
      return reads;
    }
  }
  return undefined;
}
