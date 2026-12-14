import fs from "node:fs/promises";
import type { SessionToolOverrides } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { loadEnabledBundleMcpConfig } from "../plugins/bundle-mcp.js";
import type {
  BundleMcpConfig,
  BundleMcpDataDirOwnership,
  BundleMcpDiagnostic,
  BundleMcpServerConfig,
  EnabledBundleMcpConfigResult,
} from "../plugins/bundle-mcp.types.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import { assignSafeServerNames } from "./agent-bundle-mcp-names.js";
import { partitionMcpServersByConnectionScope } from "./mcp-connection-resolver.js";

type MergedBundleMcpConfig = {
  config: BundleMcpConfig;
  safeServerNamesByServer: ReadonlyMap<string, string>;
  diagnostics: BundleMcpDiagnostic[];
  pluginIdsByServer?: Record<string, string>;
  prepareDataDirsByServer: Record<string, BundleMcpDataDirOwnership>;
};

const OPENCLAW_TRANSPORT_TO_CLI_BUNDLE_TYPE: Record<string, string> = {
  "streamable-http": "http",
  http: "http",
  sse: "sse",
  stdio: "stdio",
};

export function loadStaticBundleMcpConfig(
  params: Parameters<typeof loadMergedBundleMcpConfig>[0],
): MergedBundleMcpConfig & { requesterScopedServerNames: string[] } {
  const loaded = loadMergedBundleMcpConfig(params);
  const { staticServers, requesterScopedServerNames } = partitionMcpServersByConnectionScope(
    loaded.config.mcpServers,
  );
  return {
    ...loaded,
    config: { mcpServers: staticServers },
    prepareDataDirsByServer: Object.fromEntries(
      Object.entries(loaded.prepareDataDirsByServer).filter(([name]) =>
        Object.hasOwn(staticServers, name),
      ),
    ),
    requesterScopedServerNames,
  };
}

export async function prepareOwnedBundleMcpDataDirs(params: {
  config: BundleMcpConfig;
  prepareDataDirsByServer: Record<string, BundleMcpDataDirOwnership>;
}) {
  const mcpServers = { ...params.config.mcpServers };
  const diagnostics: BundleMcpDiagnostic[] = [];
  for (const [serverName, ownership] of Object.entries(params.prepareDataDirsByServer)) {
    if (!Object.hasOwn(mcpServers, serverName)) {
      continue;
    }
    try {
      await fs.mkdir(ownership.dataDir, { recursive: true });
    } catch (error) {
      delete mcpServers[serverName];
      diagnostics.push({
        pluginId: ownership.pluginId,
        message: `unable to prepare PLUGIN_DATA directory "${ownership.dataDir}" for MCP server "${serverName}": ${formatErrorMessage(error)}`,
      });
    }
  }
  return { config: { mcpServers }, diagnostics };
}

export function toCliBundleMcpServerConfig(server: BundleMcpServerConfig): BundleMcpServerConfig {
  const next = { ...server };
  const rawTransport = next.transport;
  delete next.transport;
  if (typeof rawTransport === "string") {
    const mapped = OPENCLAW_TRANSPORT_TO_CLI_BUNDLE_TYPE[rawTransport];
    if (mapped) {
      next.type = mapped;
    }
  }
  return next;
}

export function loadMergedBundleMcpConfig(params: {
  workspaceDir: string;
  cfg?: OpenClawConfig;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  toolOverrides?: Pick<SessionToolOverrides, "mcpServers">;
}): MergedBundleMcpConfig {
  const bundleMcp = loadEnabledBundleMcpConfig({
    workspaceDir: params.workspaceDir,
    cfg: params.cfg,
    manifestRegistry: params.manifestRegistry,
  });
  return mergeConfiguredBundleMcpServers(bundleMcp, params);
}

export function mergeConfiguredBundleMcpServers(
  bundleMcp: EnabledBundleMcpConfigResult,
  params: {
    cfg?: OpenClawConfig;
    toolOverrides?: Pick<SessionToolOverrides, "mcpServers">;
  },
): MergedBundleMcpConfig {
  const configuredMcp = params.cfg?.mcp?.servers ?? {};
  const serverOverrides = params.toolOverrides?.mcpServers;
  const enabledServers = Object.entries({
    ...bundleMcp.config.mcpServers,
    ...configuredMcp,
  }).filter(([name]) => {
    const override =
      serverOverrides && Object.hasOwn(serverOverrides, name) ? serverOverrides[name] : undefined;
    return override === true || configuredMcp[name]?.enabled !== false;
  });
  const safeServerNamesByServer = assignSafeServerNames(enabledServers.map(([name]) => name));
  const mcpServers = Object.fromEntries(
    enabledServers.filter(
      ([name]) =>
        !serverOverrides ||
        !Object.hasOwn(serverOverrides, name) ||
        serverOverrides[name] !== false,
    ),
  );
  const isUnshadowedBundleServer = ([name]: [string, unknown]) =>
    Object.hasOwn(mcpServers, name) && !Object.hasOwn(configuredMcp, name);
  const prepareDataDirsByServer = Object.fromEntries(
    Object.entries(bundleMcp.prepareDataDirsByServer ?? {}).filter(isUnshadowedBundleServer),
  );

  return {
    config: { mcpServers },
    safeServerNamesByServer,
    diagnostics: bundleMcp.diagnostics,
    pluginIdsByServer: Object.fromEntries(
      Object.entries(bundleMcp.pluginIdsByServer).filter(isUnshadowedBundleServer),
    ),
    prepareDataDirsByServer,
  };
}
