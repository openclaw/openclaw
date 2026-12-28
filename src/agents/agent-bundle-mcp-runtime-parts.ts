import { createCombinedSessionMcpRuntime } from "./agent-bundle-mcp-combined.js";
import { listOAuthServers } from "./agent-bundle-mcp-requester-connect.js";
import { loadSessionMcpConfig } from "./agent-bundle-mcp-runtime-config.js";
import { sessionMcpRuntimeOwners } from "./agent-bundle-mcp-runtime-owner.js";
import type { CreateSessionMcpRuntime } from "./agent-bundle-mcp-runtime-shared.js";
import type { SessionMcpRuntime } from "./agent-bundle-mcp-types.js";
import {
  hashMcpResolvedConnections,
  partitionMcpServersByConnectionScope,
} from "./mcp-connection-resolver.js";
import { recordAgentCleanupFailure } from "./run-cleanup-timeout.js";

type RuntimePart = SessionMcpRuntime & {
  readonly pluginOwned: boolean;
  resetStartupBackoff: () => void;
};

export function createSessionMcpRuntimeParts<T extends RuntimePart>(
  params: Parameters<CreateSessionMcpRuntime>[0],
  createServerMcpRuntime: (
    params: Parameters<CreateSessionMcpRuntime>[0] & {
      serverName: string;
      serverConfig: ReturnType<typeof loadSessionMcpConfig>;
    },
  ) => T,
  previous = new Map<string, T>(),
): SessionMcpRuntime {
  const declared = loadSessionMcpConfig({
    ...params,
    includeServerNames: undefined,
    excludeServerNames: undefined,
    logDiagnostics: true,
  });
  const config = loadSessionMcpConfig({
    ...params,
    loaded: declared.loaded,
    safeServerNamesByServer: declared.safeServerNamesByServer,
    logDiagnostics: false,
  });
  const safeNames = declared.safeServerNamesByServer;
  const configForServer = (serverName: string, nextParams = params, loaded = config.loaded) => {
    const connection = nextParams.connectionOverrides?.get(serverName);
    const serverConfig = loadSessionMcpConfig({
      ...nextParams,
      loaded,
      logDiagnostics: false,
      includeServerNames: new Set([serverName]),
      excludeServerNames: undefined,
      safeServerNamesByServer: new Map([[serverName, safeNames.get(serverName)!]]),
      toolOverrides: {
        ...nextParams.toolOverrides,
        mcpToolsDeny: Object.fromEntries(
          Object.entries(nextParams.toolOverrides?.mcpToolsDeny ?? {}).filter(
            ([name]) => name === serverName,
          ),
        ),
      },
    });
    if (connection) {
      serverConfig.fingerprint += `:${hashMcpResolvedConnections(new Map([[serverName, connection]]))}`;
    }
    return serverConfig;
  };
  const owned = new Map<string, T>();
  for (const serverName of Object.keys(config.loaded.mcpServers)) {
    const serverConfig = configForServer(serverName);
    const fingerprint = serverConfig.fingerprint;
    const existing = previous.get(serverName);
    if (
      existing?.configFingerprint === fingerprint &&
      existing.workspaceDir === params.workspaceDir &&
      existing.agentDir === params.agentDir
    ) {
      owned.set(serverName, existing);
      previous.delete(serverName);
    } else {
      owned.set(
        serverName,
        createServerMcpRuntime({
          ...params,
          serverName,
          serverConfig,
          safeServerNamesByServer: safeNames,
          configFingerprint: fingerprint,
        }),
      );
    }
  }
  const requesterConnect = params.requesterConnect;
  const connectFingerprints = new Map(
    Object.keys(requesterConnect?.catalog.servers ?? {}).map((name) => [
      name,
      configForServer(name, params, declared.loaded).fingerprint,
    ]),
  );
  let invalidated = false;
  const retiredConnectReasons = new Map<string, "removed" | "no-longer-requester">();
  /**
   * Reason for a refused requester sign-in action, resolved against the latest
   * published config when the runtime no longer observes config reloads.
   *
   * A runtime can leave the manager store while it still owns a refused
   * sign-in action (the requester connect catalog becomes empty once the
   * fingerprint is dropped). Later config changes then never reach this
   * closure, so a reason captured at reload time can promise a fresh sign-in
   * that the next message can no longer offer.
   */
  const resolveRetiredConnectReason = (
    serverName: string,
  ): "removed" | "no-longer-requester" | undefined => {
    const captured = retiredConnectReasons.get(serverName);
    if (captured) {
      return captured;
    }
    const publication = params.currentConfigPublication?.();
    if (!publication) {
      return undefined;
    }
    const liveConfig = loadSessionMcpConfig({
      ...params,
      cfg: publication.cfg,
      manifestRegistry: publication.manifestRegistry ?? params.manifestRegistry,
      loaded: undefined,
      includeServerNames: undefined,
      excludeServerNames: undefined,
      safeServerNamesByServer: undefined,
      logDiagnostics: false,
    });
    if (!Object.hasOwn(liveConfig.loaded.mcpServers, serverName)) {
      return "removed";
    }
    const requesterServerNames = new Set(
      listOAuthServers(Object.keys(liveConfig.loaded.mcpServers), liveConfig.loaded.mcpServers).map(
        (entry) => entry.serverName,
      ),
    );
    return requesterServerNames.has(serverName) ? undefined : "no-longer-requester";
  };
  let pendingDisposal = Promise.resolve();
  let cleanupFailure: PromiseRejectedResult | undefined;
  const disposeParts = (parts: SessionMcpRuntime[]) => {
    pendingDisposal = Promise.allSettled([
      pendingDisposal,
      ...parts.map(async (part) => {
        await part.dispose();
        if (!part.joinCleanup) {
          throw new Error("MCP runtime does not expose cleanup ownership");
        }
        await part.joinCleanup();
      }),
    ]).then((results) => {
      cleanupFailure ??= results.find((result) => result.status === "rejected");
    });
    return pendingDisposal;
  };
  const runtime = createCombinedSessionMcpRuntime({
    ...params,
    parts: [...owned.values()],
    serverOwners: new Map(owned),
  });
  runtime.configFingerprint = params.configFingerprint ?? config.fingerprint;
  runtime.requesterScope = params.requesterScope;
  runtime.requesterConnect = requesterConnect && {
    ...requesterConnect,
    get catalog() {
      const catalog = requesterConnect.catalog;
      return {
        ...catalog,
        servers: Object.fromEntries(
          Object.entries(catalog.servers).filter(([name]) => connectFingerprints.has(name)),
        ),
        tools: catalog.tools.filter((tool) => connectFingerprints.has(tool.serverName)),
      };
    },
    createExecute(serverName, options) {
      const execute = requesterConnect.createExecute(serverName, options);
      return (
        execute &&
        (async (...args) => {
          if (!connectFingerprints.has(serverName)) {
            const retiredReason = resolveRetiredConnectReason(serverName);
            throw new Error(
              retiredReason === "removed"
                ? `bundle-mcp runtime disposed for session ${params.sessionId}; MCP sign-in action for server "${serverName}" is no longer valid; this server was removed from the configuration`
                : retiredReason === "no-longer-requester"
                  ? `bundle-mcp runtime disposed for session ${params.sessionId}; MCP sign-in action for server "${serverName}" is no longer valid; this server no longer offers per-requester sign-in`
                  : `bundle-mcp runtime disposed for session ${params.sessionId}; MCP sign-in action for server "${serverName}" is no longer valid after a configuration change; request a fresh sign-in action on the next message`,
            );
          }
          return await execute(...args);
        })
      );
    },
  };
  runtime.mcpAppsEnabled = params.cfg?.mcp?.apps?.enabled === true;
  const joinParts = runtime.joinCleanup;
  runtime.joinCleanup = async () => {
    await pendingDisposal;
    try {
      await joinParts?.();
    } catch (error) {
      cleanupFailure ??= { status: "rejected", reason: error };
    }
    if (cleanupFailure) {
      recordAgentCleanupFailure();
      throw cleanupFailure.reason;
    }
  };
  runtime.dispose = async () => {
    connectFingerprints.clear();
    invalidated = true;
    const retired = [...owned.values()];
    owned.clear();
    sessionMcpRuntimeOwners.delete(runtime);
    await disposeParts(retired);
    if (cleanupFailure) {
      recordAgentCleanupFailure();
    }
  };
  sessionMcpRuntimeOwners.set(runtime, {
    hasServers: () => owned.size > 0,
    isCurrent: () => !invalidated,
    replace: (nextParams) =>
      createSessionMcpRuntimeParts(nextParams, createServerMcpRuntime, owned),
    async retireUnusedServers(retainedServerNames) {
      if (invalidated) {
        return;
      }
      const retired: SessionMcpRuntime[] = [];
      for (const [serverName, part] of owned) {
        if (!retainedServerNames.has(serverName) && (part.activeLeases ?? 0) === 0) {
          owned.delete(serverName);
          retired.push(part);
        }
      }
      if (retired.length === 0) {
        return;
      }
      invalidated = true;
      await disposeParts(retired);
      if (cleanupFailure) {
        recordAgentCleanupFailure();
      }
    },
    async reload({ cfg, manifestRegistry, reloadPlugins }) {
      const nextParams = { ...params, cfg, manifestRegistry };
      const nextConfig = loadSessionMcpConfig({
        ...nextParams,
        includeServerNames: undefined,
        excludeServerNames: undefined,
        safeServerNamesByServer: undefined,
        logDiagnostics: false,
      });
      const nextSafeNames = nextConfig.safeServerNamesByServer;
      const { requesterScopedServerNames } = partitionMcpServersByConnectionScope(
        nextConfig.loaded.mcpServers,
      );
      const oauthRequesterServerNames = new Set(
        listOAuthServers(
          Object.keys(nextConfig.loaded.mcpServers),
          nextConfig.loaded.mcpServers,
        ).map((entry) => entry.serverName),
      );
      for (const [name, fingerprint] of connectFingerprints) {
        if (
          (reloadPlugins && !Object.hasOwn(params.cfg?.mcp?.servers ?? {}, name)) ||
          cfg.gateway?.publicOrigin !== params.cfg?.gateway?.publicOrigin ||
          configForServer(name, nextParams, nextConfig.loaded).fingerprint !== fingerprint ||
          nextSafeNames.get(name) !== safeNames.get(name)
        ) {
          invalidated = true;
          connectFingerprints.delete(name);
          if (!Object.hasOwn(nextConfig.loaded.mcpServers, name)) {
            retiredConnectReasons.set(name, "removed");
          } else if (!oauthRequesterServerNames.has(name)) {
            retiredConnectReasons.set(name, "no-longer-requester");
          } else {
            retiredConnectReasons.delete(name);
          }
        }
      }
      const retired: SessionMcpRuntime[] = [];
      for (const [serverName, part] of owned) {
        part.resetStartupBackoff();
        if (
          (reloadPlugins && part.pluginOwned) ||
          !Object.hasOwn(nextConfig.loaded.mcpServers, serverName) ||
          requesterScopedServerNames.includes(serverName) !== Boolean(params.requesterScope) ||
          nextSafeNames.get(serverName) !== safeNames.get(serverName) ||
          configForServer(serverName, nextParams, nextConfig.loaded).fingerprint !==
            part.configFingerprint
        ) {
          invalidated = true;
          owned.delete(serverName);
          retired.push(part);
        }
      }
      await disposeParts(retired);
    },
  });
  return runtime;
}
