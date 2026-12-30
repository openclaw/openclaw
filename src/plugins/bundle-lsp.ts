import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { applyMergePatch } from "../config/merge-patch.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  extractBundleServerMap,
  loadEnabledBundleConfig,
  readBundleJsonObject,
} from "./bundle-config-shared.js";
import {
  CLAUDE_BUNDLE_MANIFEST_RELATIVE_PATH,
  loadBundleManifestFile,
  resolveBundleComponentPaths,
} from "./bundle-manifest.js";
import type { PluginManifestRegistry } from "./manifest-registry.js";
import type { PluginBundleFormat } from "./manifest-types.js";

type BundleLspConfig = {
  lspServers: Record<string, Record<string, unknown>>;
};

type BundleLspLayers = BundleLspConfig & { inline?: BundleLspConfig["lspServers"] };

type BundleLspRuntimeSupport = {
  supportedServerNames: string[];
  unsupportedServerNames: string[];
  diagnostics: string[];
};

const hasLspCommand = (server: Record<string, unknown> | undefined) =>
  typeof server?.command === "string" && server.command.trim().length > 0;

function loadBundleLspConfig(params: { rootDir: string; bundleFormat: PluginBundleFormat }): {
  config: BundleLspLayers;
  diagnostics: string[];
} {
  if (params.bundleFormat !== "claude") {
    return { config: { lspServers: {} }, diagnostics: [] };
  }

  const manifestLoaded = loadBundleManifestFile({
    rootDir: params.rootDir,
    manifestRelativePath: CLAUDE_BUNDLE_MANIFEST_RELATIVE_PATH,
    rejectHardlinks: true,
    allowMissing: true,
  });
  if (!manifestLoaded.ok) {
    return { config: { lspServers: {} }, diagnostics: [manifestLoaded.error] };
  }

  let merged: BundleLspConfig = { lspServers: {} };
  const filePaths = resolveBundleComponentPaths(manifestLoaded.raw.lspServers, params.rootDir, [
    ".lsp.json",
  ]);
  const diagnostics: string[] = [];
  for (const relativePath of filePaths) {
    const result = readBundleJsonObject({
      rootDir: params.rootDir,
      relativePath,
      allowMissing: true,
    });
    if (!result.ok) {
      diagnostics.push(
        result.reason === "open" ? result.error : `unable to read ${relativePath}: ${result.error}`,
      );
    }
    merged = applyMergePatch(merged, {
      lspServers: result.ok ? extractBundleServerMap(result.raw, ["lspServers"]) : {},
    }) as BundleLspConfig;
  }
  const raw = structuredClone(manifestLoaded.raw.lspServers);
  const inline = extractBundleServerMap(applyMergePatch({}, raw), []);
  return { config: { ...merged, inline }, diagnostics };
}

function finalizeBundleLspConfig({ lspServers, inline = {} }: BundleLspLayers): BundleLspConfig {
  for (const [name, server] of Object.entries(inline)) {
    const existing = Object.hasOwn(lspServers, name) ? lspServers[name] : undefined;
    if (!hasLspCommand(existing)) {
      const next = asRecord(applyMergePatch(server, existing ?? {}));
      lspServers[name] = hasLspCommand(server) ? { ...next, command: server.command } : next;
    }
  }
  return { lspServers };
}

export function inspectBundleLspRuntimeSupport(params: {
  pluginId: string;
  rootDir: string;
  bundleFormat: PluginBundleFormat;
}): BundleLspRuntimeSupport {
  const { config, diagnostics } = loadBundleLspConfig(params);
  const supportedServerNames: string[] = [];
  const unsupportedServerNames: string[] = [];
  for (const [name, server] of Object.entries(finalizeBundleLspConfig(config).lspServers)) {
    const supported = hasLspCommand(server);
    (supported ? supportedServerNames : unsupportedServerNames).push(name);
  }
  return {
    supportedServerNames,
    unsupportedServerNames,
    diagnostics,
  };
}

export function loadEnabledBundleLspConfig(params: {
  workspaceDir: string;
  cfg?: OpenClawConfig;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
}): { config: BundleLspConfig; diagnostics: Array<{ pluginId: string; message: string }> } {
  const loaded = loadEnabledBundleConfig<BundleLspLayers>({
    workspaceDir: params.workspaceDir,
    cfg: params.cfg,
    manifestRegistry: params.manifestRegistry,
    createEmptyConfig: () => ({ lspServers: {} }),
    loadBundleConfig: loadBundleLspConfig,
  });
  return { config: finalizeBundleLspConfig(loaded.config), diagnostics: loaded.diagnostics };
}
