import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeMcpToolDenials } from "../config/sessions/session-tool-overrides.js";
import type { SessionToolOverrides } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { logWarn } from "../logger.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import { assignSafeServerNames, TOOL_NAME_SEPARATOR } from "./agent-bundle-mcp-names.js";
import { loadEmbeddedAgentMcpConfig } from "./embedded-agent-mcp.js";
import {
  partitionMcpServersByConnectionScope,
  redactMcpServersForFingerprint,
} from "./mcp-connection-resolver.js";
import { createMcpServerToolDenyMatcher } from "./tool-policy-match.js";

type LoadedMcpConfig = ReturnType<typeof loadEmbeddedAgentMcpConfig>;

const SESSION_KEY_TEMPLATE = "${OPENCLAW_MCP_SESSION_KEY}";

// Resolves before fingerprinting, so runtimes, catalogs, and backoff never cross session keys.
function resolveSessionKeyHeaders(
  mcpServers: LoadedMcpConfig["mcpServers"],
  sessionKey?: string,
): LoadedMcpConfig["mcpServers"] {
  if (!sessionKey) {
    return mcpServers;
  }
  return Object.fromEntries(
    Object.entries(mcpServers).map(([serverName, server]) => [
      serverName,
      isRecord(server.headers)
        ? {
            ...server,
            headers: Object.fromEntries(
              Object.entries(server.headers).map(([name, value]) => [
                name,
                typeof value === "string"
                  ? value.replaceAll(SESSION_KEY_TEMPLATE, () => sessionKey)
                  : value,
              ]),
            ),
          }
        : server,
    ]),
  );
}

export function loadSessionMcpConfig(params: {
  workspaceDir: string;
  sessionKey?: string;
  cfg?: OpenClawConfig;
  loaded?: LoadedMcpConfig;
  logDiagnostics?: boolean;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  includeServerNames?: ReadonlySet<string>;
  excludeServerNames?: ReadonlySet<string>;
  redactConnectionServerNames?: ReadonlySet<string>;
  safeServerNamesByServer?: ReadonlyMap<string, string>;
  toolOverrides?: Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny">;
  toolDenylist?: string[];
}): {
  loaded: LoadedMcpConfig;
  fingerprint: string;
  safeServerNamesByServer: ReadonlyMap<string, string>;
} {
  const loaded =
    params.loaded ??
    loadEmbeddedAgentMcpConfig({
      workspaceDir: params.workspaceDir,
      cfg: params.cfg,
      manifestRegistry: params.manifestRegistry,
      toolOverrides: params.toolOverrides,
    });
  if (params.logDiagnostics !== false) {
    for (const diagnostic of loaded.diagnostics) {
      logWarn(`bundle-mcp: ${diagnostic.pluginId}: ${diagnostic.message}`);
    }
  }
  const safeServerNamesByServer =
    params.safeServerNamesByServer ?? assignSafeServerNames(Object.keys(loaded.mcpServers));
  const safeServerNames =
    safeServerNamesByServer.size === 0
      ? undefined
      : Object.fromEntries(
          [...safeServerNamesByServer.entries()].toSorted(([a], [b]) => a.localeCompare(b)),
        );
  const mcpAppsEnabled = params.cfg?.mcp?.apps?.enabled === true;
  const mcpToolsDeny = normalizeMcpToolDenials(params.toolOverrides?.mcpToolsDeny);
  let mcpServers = resolveSessionKeyHeaders(loaded.mcpServers, params.sessionKey);
  const { includeServerNames, excludeServerNames, toolDenylist } = params;
  if (includeServerNames || excludeServerNames || toolDenylist?.length) {
    const filtered: typeof mcpServers = {};
    const isDenied = createMcpServerToolDenyMatcher(toolDenylist);
    for (const [serverName, rawServer] of Object.entries(mcpServers)) {
      if (includeServerNames && !includeServerNames.has(serverName)) {
        continue;
      }
      if (excludeServerNames?.has(serverName)) {
        continue;
      }
      if (isDenied(safeServerNamesByServer.get(serverName) ?? serverName)) {
        continue;
      }
      filtered[serverName] = rawServer;
    }
    mcpServers = filtered;
  }
  const prepareDataDirsByServer = Object.fromEntries(
    Object.entries(loaded.prepareDataDirsByServer ?? {}).filter(([serverName]) =>
      Object.hasOwn(mcpServers, serverName),
    ),
  );
  const fingerprintServers = params.redactConnectionServerNames?.size
    ? redactMcpServersForFingerprint(mcpServers, params.redactConnectionServerNames)
    : mcpServers;
  return {
    safeServerNamesByServer,
    loaded: {
      ...loaded,
      mcpServers,
      prepareDataDirsByServer,
    },
    fingerprint: sha256Hex(
      JSON.stringify({
        servers: fingerprintServers,
        mcpAppsEnabled,
        ...(safeServerNames ? { safeServerNames } : {}),
        mcpToolsDeny,
      }),
    ),
  };
}

export function listSessionMcpNamespaces(
  { loaded, safeServerNamesByServer }: ReturnType<typeof loadSessionMcpConfig>,
  serverNames = Object.keys(loaded.mcpServers),
) {
  return serverNames.flatMap((name) => {
    const safe = Object.hasOwn(loaded.mcpServers, name)
      ? safeServerNamesByServer.get(name)
      : undefined;
    return safe ? [safe + TOOL_NAME_SEPARATOR] : [];
  });
}

export function resolveSessionMcpConfigSummary(params: {
  workspaceDir: string;
  sessionKey?: string;
  cfg?: OpenClawConfig;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  toolOverrides?: Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny">;
  toolDenylist?: string[];
}): { fingerprint: string; serverNames: string[]; pluginIdsByServer: ReadonlyMap<string, string> } {
  const { loaded, safeServerNamesByServer } = loadSessionMcpConfig({
    ...params,
    logDiagnostics: false,
  });
  const declaredServerNames = Object.keys(loaded.mcpServers);
  const serverNames = declaredServerNames.toSorted((a, b) => a.localeCompare(b));
  const { requesterScopedServerNames } = partitionMcpServersByConnectionScope(loaded.mcpServers);
  const { fingerprint } = loadSessionMcpConfig({
    ...params,
    loaded,
    logDiagnostics: false,
    ...(requesterScopedServerNames.length > 0
      ? { excludeServerNames: new Set(requesterScopedServerNames) }
      : {}),
    safeServerNamesByServer,
  });
  return {
    fingerprint,
    serverNames,
    pluginIdsByServer: new Map(Object.entries(loaded.pluginIdsByServer ?? {})),
  };
}
