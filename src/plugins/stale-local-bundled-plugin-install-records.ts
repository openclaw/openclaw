// Detects stale local bundled plugin install records.
import fs from "node:fs";
import path from "node:path";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { resolveUserPath } from "../utils.js";
import { isForeignBundledPluginRoot } from "./bundled-dir.js";
import { normalizeBundledLookupPath } from "./bundled-load-path-aliases.js";
import { resolveBundledPluginSources, type BundledPluginSource } from "./bundled-sources.js";
import { isBundledPluginInsideDevSourceRoot } from "./dev-source-root.js";

/** Stale install record that points at old or deleted compiled bundled plugin output. */
export type StaleLocalBundledPluginInstallRecord = {
  pluginId: string;
  record: PluginInstallRecord;
  stalePath: string;
  bundledPath: string;
};

function normalizePathForCompare(rawPath: string, env?: NodeJS.ProcessEnv): string {
  return path.resolve(normalizeBundledLookupPath(resolveUserPath(rawPath, env)));
}

function primaryInstallRecordPath(record: PluginInstallRecord): string | null {
  if (typeof record.installPath === "string" && record.installPath.trim()) {
    return record.installPath;
  }
  if (typeof record.sourcePath === "string" && record.sourcePath.trim()) {
    return record.sourcePath;
  }
  return null;
}

// A deleted root leaves no ownership evidence, but nothing can load from it either.
// Only compiled output under the current plugin's directory name qualifies, so a
// missing source checkout (extensions/<id>) keeps its record until it comes back.
function isDeletedCompiledBundleRoot(stalePath: string, bundledPath: string): boolean {
  const extensionsDir = path.dirname(stalePath);
  return (
    path.basename(stalePath) === path.basename(bundledPath) &&
    path.basename(extensionsDir) === "extensions" &&
    ["dist", "dist-runtime"].includes(path.basename(path.dirname(extensionsDir))) &&
    !fs.existsSync(stalePath)
  );
}

/** Lists path install records that still point at stale compiled bundled plugin output. */
export function listStaleLocalBundledPluginInstallRecords(params: {
  installRecords: Record<string, PluginInstallRecord>;
  /** Configured plugins.load.paths; a deleted root they still select stays explicit. */
  loadPaths?: readonly string[];
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  bundled?: ReadonlyMap<string, BundledPluginSource>;
}): StaleLocalBundledPluginInstallRecord[] {
  const bundled =
    params.bundled ??
    resolveBundledPluginSources({
      workspaceDir: params.workspaceDir,
      env: params.env,
    });
  const stale: StaleLocalBundledPluginInstallRecord[] = [];
  const selectedPaths = new Set(
    (params.loadPaths ?? []).map((loadPath) => normalizePathForCompare(loadPath, params.env)),
  );

  for (const [pluginId, record] of Object.entries(params.installRecords).toSorted(
    ([left], [right]) => left.localeCompare(right),
  )) {
    if (record.source !== "path") {
      continue;
    }
    const bundledSource = bundled.get(pluginId);
    if (!bundledSource?.localPath) {
      continue;
    }
    const recordPath = primaryInstallRecordPath(record);
    if (!recordPath) {
      continue;
    }
    const stalePath = normalizePathForCompare(recordPath, params.env);
    const bundledPath = normalizePathForCompare(bundledSource.localPath, params.env);
    if (stalePath === bundledPath) {
      continue;
    }
    if (
      !(
        isForeignBundledPluginRoot(stalePath, params.env) ||
        (!selectedPaths.has(stalePath) && isDeletedCompiledBundleRoot(stalePath, bundledPath))
      ) ||
      isBundledPluginInsideDevSourceRoot({ rootDir: stalePath, env: params.env ?? process.env })
    ) {
      continue;
    }
    stale.push({
      pluginId,
      record,
      stalePath,
      bundledPath,
    });
  }

  return stale;
}
