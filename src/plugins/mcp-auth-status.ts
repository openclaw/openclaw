import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { PluginsInspectResult } from "../../packages/gateway-protocol/src/schema/plugins.js";
import { mergeConfiguredBundleMcpServers } from "../agents/bundle-mcp-config.js";
import { resolveMcpAuthProfileId } from "../agents/mcp-auth-profile.js";
import { partitionMcpServersByConnectionScope } from "../agents/mcp-connection-resolver.js";
import { operatorMcpOAuthIdentity } from "../agents/mcp-oauth-identity.js";
import { resolveMcpTransportConfig } from "../agents/mcp-transport-config.js";
import { resolveRuntimeConfigCacheKey } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadEnabledBundleMcpConfig, loadPluginMcpCleanupCandidates } from "./bundle-mcp.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import type { PluginMcpAuthDeclarations } from "./plugin-cache-metadata.js";
import { getPluginMetadataSnapshotCache, withPluginCache } from "./plugin-cache.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";

function resolveOAuthMcpConnection(serverName: string, server: unknown) {
  const raw = asOptionalObjectRecord(server);
  if (!raw || raw.enabled === false) {
    return undefined;
  }
  const config = resolveMcpTransportConfig(serverName, raw, { logWarnings: false });
  if (config?.kind !== "http" || config.auth !== "oauth" || resolveMcpAuthProfileId(raw)) {
    return undefined;
  }
  const partition = partitionMcpServersByConnectionScope({ [serverName]: raw });
  if (partition.oauthRequesterServerNames.includes(serverName)) {
    return { config, scope: "per-requester" as const };
  }
  if (Object.hasOwn(partition.staticServers, serverName)) {
    return { config, scope: "shared" as const };
  }
  return undefined;
}

export function resolveOperatorMcpOAuthConfig(serverName: string, server: unknown) {
  const resolved = resolveOAuthMcpConnection(serverName, server);
  return resolved?.scope === "shared" ? resolved.config : undefined;
}

function resolvePluginMcpAuthDeclarations(
  config: OpenClawConfig,
  metadata: PluginMetadataSnapshot,
): PluginMcpAuthDeclarations {
  const cache = getPluginMetadataSnapshotCache(metadata);
  let byConfig = cache.metadata.mcpAuthDeclarations.get(metadata);
  if (!byConfig) {
    byConfig = new WeakMap();
    cache.metadata.mcpAuthDeclarations.set(metadata, byConfig);
  }
  const configKey = resolveRuntimeConfigCacheKey(config);
  const cached = byConfig.get(config);
  if (cached?.configKey === configKey) {
    return cached.declarations;
  }
  const bundled = withPluginCache(cache, () =>
    loadEnabledBundleMcpConfig({
      cfg: config,
      workspaceDir: metadata.workspaceDir ?? "",
      manifestRegistry: metadata.manifestRegistry,
    }),
  );
  const byPluginId = new Map<string, { serverName: string; url: string }[]>();
  for (const [serverName, pluginId] of Object.entries(bundled.pluginIdsByServer).toSorted(
    ([a], [b]) => a.localeCompare(b),
  )) {
    const transport = resolveMcpTransportConfig(serverName, bundled.config.mcpServers[serverName], {
      logWarnings: false,
    });
    if (transport?.kind === "http") {
      const servers = byPluginId.get(pluginId) ?? [];
      servers.push({ serverName, url: transport.url });
      byPluginId.set(pluginId, servers);
    }
  }
  const declarations = { byPluginId, bundled };
  byConfig.set(config, { configKey, declarations });
  return declarations;
}

function resolveEffectiveMcpServers(config: OpenClawConfig, metadata?: PluginMetadataSnapshot) {
  return metadata
    ? mergeConfiguredBundleMcpServers(resolvePluginMcpAuthDeclarations(config, metadata).bundled, {
        cfg: config,
      }).config.mcpServers
    : config.mcp?.servers;
}

export function resolveOperatorMcpOAuthConnection(params: {
  config: OpenClawConfig;
  metadata?: PluginMetadataSnapshot;
  serverName: string;
}) {
  const server = resolveEffectiveMcpServers(params.config, params.metadata)?.[params.serverName];
  const config = resolveOperatorMcpOAuthConfig(params.serverName, server);
  return config && server ? { config, server } : undefined;
}

export type PluginMcpOAuthEndpoint = {
  serverName: string;
  url: string;
  scope?: "shared" | "per-requester";
};

export function listPluginMcpOAuthEndpoints(
  records: readonly PluginManifestRecord[],
): PluginMcpOAuthEndpoint[] {
  return records.flatMap((record) => {
    const { primary, admittedFallbacks } = loadPluginMcpCleanupCandidates(record);
    const primaryEndpoints = Object.entries(primary).flatMap<PluginMcpOAuthEndpoint>(
      ([serverName, server]) => {
        const transport = resolveMcpTransportConfig(serverName, server, { logWarnings: false });
        return transport?.kind === "http" ? [{ serverName, url: transport.url }] : [];
      },
    );
    const admittedFallbackEndpoints = Object.entries(
      admittedFallbacks,
    ).flatMap<PluginMcpOAuthEndpoint>(([serverName, server]) => {
      const resolved = resolveOAuthMcpConnection(serverName, server);
      return resolved ? [{ serverName, url: resolved.config.url, scope: resolved.scope }] : [];
    });
    return [...primaryEndpoints, ...admittedFallbackEndpoints];
  });
}

export async function clearRemovedPluginMcpOAuth(params: {
  endpoints: readonly PluginMcpOAuthEndpoint[];
  config: OpenClawConfig;
  survivingMetadata?: readonly PluginMetadataSnapshot[];
  assertCurrent: () => void;
}): Promise<string[]> {
  if (params.endpoints.length === 0) {
    return [];
  }
  const workspaceServers =
    params.survivingMetadata?.map((metadata) =>
      resolveEffectiveMcpServers(params.config, metadata),
    ) ?? [];
  const { clearMcpOAuthCredentials, clearMcpOAuthRequesters, clearMcpOAuthServer } =
    await import("../agents/mcp-oauth.js");
  const warnings: string[] = [];
  for (const { serverName, url, scope } of params.endpoints) {
    const configured = resolveMcpTransportConfig(
      serverName,
      params.config.mcp?.servers?.[serverName],
      { logWarnings: false },
    );
    if (configured?.kind === "http" && configured.url === url) {
      continue;
    }
    if (scope && Object.hasOwn(params.config.mcp?.servers ?? {}, serverName)) {
      continue;
    }
    let keepShared = scope === "per-requester";
    let keepRequesters = scope === "shared";
    for (const servers of workspaceServers) {
      const resolved = resolveOAuthMcpConnection(serverName, servers?.[serverName]);
      if (resolved?.config.url === url) {
        keepShared ||= resolved.scope === "shared";
        keepRequesters ||= resolved.scope === "per-requester";
      }
    }
    if (keepShared && keepRequesters) {
      continue;
    }
    const identity = operatorMcpOAuthIdentity(serverName, url);
    const authority = { assertCurrent: params.assertCurrent };
    try {
      if (keepShared) {
        await clearMcpOAuthRequesters(identity, undefined, authority);
      } else if (keepRequesters) {
        await clearMcpOAuthCredentials(identity, authority);
      } else {
        await clearMcpOAuthServer(identity, authority);
      }
    } catch {
      params.assertCurrent();
      warnings.push(
        `The saved sign-in for MCP server "${serverName}" could not be removed. Reinstall the plugin and select Sign out to remove it.`,
      );
    }
  }
  return warnings;
}

export async function readPluginMcpAuthStatus(params: {
  config: OpenClawConfig;
  pluginId: string;
  metadata: PluginMetadataSnapshot;
}): Promise<PluginsInspectResult["mcpAuth"]> {
  const declarations = resolvePluginMcpAuthDeclarations(params.config, params.metadata);
  const servers = mergeConfiguredBundleMcpServers(declarations.bundled, {
    cfg: params.config,
  }).config.mcpServers;
  const identities = (declarations.byPluginId.get(params.pluginId) ?? []).flatMap(
    ({ serverName: name, url }) => {
      const configured = resolveOperatorMcpOAuthConfig(name, servers[name]);
      return configured && configured.url === url
        ? [operatorMcpOAuthIdentity(name, configured.url)]
        : [];
    },
  );
  if (identities.length === 0) {
    return undefined;
  }
  const { readMcpOAuthCredentialsStatuses } = await import("../agents/mcp-oauth.js");
  const statuses = await readMcpOAuthCredentialsStatuses(identities);
  return identities.map((identity, index) => ({
    serverName: identity.serverName,
    state: statuses[index]!.state,
  }));
}
