import path from "node:path";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { sanitizeForLog } from "../../../../packages/terminal-core/src/ansi.js";
import { resolveAgentWorkspaceDir, tryResolveDefaultAgentId } from "../../../agents/agent-scope.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import {
  buildBundledPluginLoadPathAliases,
  normalizeBundledLookupPath,
  parseLegacyBundledPluginPath,
  parsePackagedBundledPluginPath,
} from "../../../plugins/bundled-load-path-aliases.js";
import { resolveBundledPluginSources } from "../../../plugins/bundled-sources.js";
import { findUninspectedPluginDiagnostic } from "../../../plugins/discovery-availability.js";
import { discoverConfiguredPluginLoadPaths } from "../../../plugins/discovery.js";
import { loadInstalledPluginIndexInstallRecordsSync } from "../../../plugins/installed-plugin-index-record-reader.js";
import { managedGitBundle } from "../../../plugins/managed-git-bundle.js";
import { resolveUserPath } from "../../../utils.js";

type BundledPluginLoadPathHit = {
  pluginId: string;
  fromPath: string;
  toPath: string;
  pathLabel: string;
};

function isOpenClawNodeModulesPackageRoot(packageRoot: string): boolean {
  const normalized = normalizeBundledLookupPath(packageRoot);
  const packageDir = path.basename(normalized);
  const parentDir = path.basename(path.dirname(normalized));
  return packageDir === "openclaw" && parentDir === "node_modules";
}

export function scanBundledPluginLoadPathMigrations(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
): BundledPluginLoadPathHit[] {
  const plugins = asNullableRecord(cfg.plugins);
  const load = asNullableRecord(plugins?.load);
  const rawPaths = Array.isArray(load?.paths) ? load.paths : [];
  if (rawPaths.length === 0) {
    return [];
  }

  const defaultAgentId = tryResolveDefaultAgentId(cfg);
  const bundled = resolveBundledPluginSources({
    workspaceDir: defaultAgentId ? resolveAgentWorkspaceDir(cfg, defaultAgentId) : undefined,
    env,
  });
  if (bundled.size === 0) {
    return [];
  }

  let persisted: ReturnType<typeof loadInstalledPluginIndexInstallRecordsSync> | undefined;
  const bundledPathMap = new Map<string, { pluginId: string; toPath: string }>();
  const packagedBundledLeafMap = new Map<string, { pluginId: string; toPath: string }>();
  for (const source of bundled.values()) {
    const target = { pluginId: source.pluginId, toPath: source.localPath };
    for (const alias of buildBundledPluginLoadPathAliases(source.localPath)) {
      bundledPathMap.set(normalizeBundledLookupPath(alias.path), target);
    }
    const managed = managedGitBundle(source, env);
    if (managed) {
      const record =
        cfg.plugins?.installs?.[source.pluginId] ??
        (persisted ??= loadInstalledPluginIndexInstallRecordsSync({ env }))[source.pluginId];
      if (record?.source === "path" && record.sourcePath && managed.owns(record)) {
        bundledPathMap.set(normalizeBundledLookupPath(record.sourcePath), target);
      }
    }
    const packaged = parsePackagedBundledPluginPath(source.localPath);
    if (packaged) {
      packagedBundledLeafMap.set(normalizeBundledLookupPath(packaged.bundledLeaf), target);
    }
  }

  const { diagnostics } = discoverConfiguredPluginLoadPaths({
    loadPaths: rawPaths.filter((rawPath): rawPath is string => typeof rawPath === "string"),
    env,
  });
  const hits: BundledPluginLoadPathHit[] = [];
  for (const rawPath of rawPaths) {
    if (typeof rawPath !== "string") {
      continue;
    }
    const normalized = normalizeBundledLookupPath(resolveUserPath(rawPath, env));
    if (
      findUninspectedPluginDiagnostic(
        diagnostics.filter(
          (diagnostic) =>
            diagnostic.source !== undefined &&
            normalizeBundledLookupPath(diagnostic.source) === normalized,
        ),
      )
    ) {
      continue;
    }
    let match = bundledPathMap.get(normalized);
    if (!match) {
      const old =
        parsePackagedBundledPluginPath(normalized) ?? parseLegacyBundledPluginPath(normalized);
      match =
        old?.packageRoot && old.bundledLeaf && isOpenClawNodeModulesPackageRoot(old.packageRoot)
          ? packagedBundledLeafMap.get(normalizeBundledLookupPath(old.bundledLeaf))
          : undefined;
    }
    if (!match) {
      continue;
    }
    hits.push({
      pluginId: match.pluginId,
      fromPath: rawPath,
      toPath: match.toPath,
      pathLabel: "plugins.load.paths",
    });
  }

  return hits;
}

export function collectBundledPluginLoadPathWarnings(params: {
  hits: BundledPluginLoadPathHit[];
  doctorFixCommand: string;
}): string[] {
  if (params.hits.length === 0) {
    return [];
  }
  const lines = params.hits.map(
    (hit) =>
      `- ${hit.pathLabel}: bundled plugin path "${hit.fromPath}" still aliases ${hit.pluginId}; OpenClaw loads the packaged bundled plugin from "${hit.toPath}".`,
  );
  lines.push(`- Run "${params.doctorFixCommand}" to remove these redundant bundled plugin paths.`);
  return lines.map((line) => sanitizeForLog(line));
}

export function maybeRepairBundledPluginLoadPaths(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
): {
  config: OpenClawConfig;
  changes: string[];
} {
  const hits = scanBundledPluginLoadPathMigrations(cfg, env);
  if (hits.length === 0) {
    return { config: cfg, changes: [] };
  }

  const next = structuredClone(cfg);
  const load = next.plugins?.load;
  if (!Array.isArray(load?.paths)) {
    return { config: cfg, changes: [] };
  }

  const removable = new Set(
    hits.map((hit) => normalizeBundledLookupPath(resolveUserPath(hit.fromPath, env))),
  );
  load.paths = Array.from(load.paths).filter(
    (entry) =>
      typeof entry !== "string" ||
      !removable.has(normalizeBundledLookupPath(resolveUserPath(entry, env))),
  );

  return {
    config: next,
    changes: hits.map(
      (hit) => `- plugins.load.paths: removed bundled ${hit.pluginId} path alias ${hit.fromPath}`,
    ),
  };
}
