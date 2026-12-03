import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { materializeRequesterScopedMcpToolsForHarnessRunCore } from "./agent-bundle-mcp-harness.js";
import { setBundleMcpToolServerInstructions } from "./agent-bundle-mcp-instructions.js";
import { getAdvertisedScopedMcpCatalog } from "./agent-bundle-mcp-manager-api.js";
import { TOOL_NAME_SEPARATOR } from "./agent-bundle-mcp-names.js";
import { loadSessionMcpConfig } from "./agent-bundle-mcp-runtime-config.js";
import {
  acquireSessionMcpRuntime,
  materializeBundleMcpToolsForRun,
} from "./agent-bundle-mcp-tools.js";
import type { BundleMcpToolRuntime } from "./agent-bundle-mcp-types.js";
import type { resolveConversationCapabilityProfile } from "./conversation-capability-profile.js";

type ConversationCapabilityProfile = ReturnType<typeof resolveConversationCapabilityProfile>;
import { applyFinalEffectiveToolPolicy } from "./embedded-agent-runner/effective-tool-policy.js";
import {
  applyEmbeddedAttemptToolsAllow,
  shouldCreateBundleMcpRuntimeForAttempt,
} from "./embedded-agent-runner/run/attempt-tool-construction-plan.js";
import type { AnyAgentTool } from "./tools/common.js";

/** Run-owned configured MCP tools served through the OpenClaw loopback bridge. */
export type LoopbackBundleMcpResult = {
  tools: readonly AnyAgentTool[];
  /** Transfers disposal to the prepared run's cleanup chain. */
  takeCleanup: () => () => Promise<void>;
  [Symbol.asyncDispose]: () => Promise<void>;
};

export type PrepareLoopbackBundleMcpParams = {
  config: OpenClawConfig;
  workspaceDir: string;
  agentId: string;
  agentDir: string;
  sessionId?: string;
  sessionKey?: string;
  senderId?: string;
  agentAccountId?: string;
  messageChannel?: string;
  storeAdmission?: object;
  toolOverrides?: Parameters<typeof loadSessionMcpConfig>[0]["toolOverrides"];
  disableTools?: boolean;
  toolsAllow?: string[];
  explicitToolDenylist?: string[];
  resolveCapabilityProfile: () => Promise<ConversationCapabilityProfile> | ConversationCapabilityProfile;
  logInfo?: (message: string) => void;
  logWarn?: (message: string) => void;
};

/**
 * Materialize configured `mcp.servers` and enabled bundled plugin MCPs for
 * Gateway loopback bridge runs (used by both CLI runners and ACP turns).
 */
export async function prepareLoopbackBundleMcpShared(
  params: PrepareLoopbackBundleMcpParams,
): Promise<LoopbackBundleMcpResult | undefined> {
  if (!params.sessionId) {
    return undefined;
  }
  const configuredServers = loadSessionMcpConfig({
    workspaceDir: params.workspaceDir,
    cfg: params.config,
    toolOverrides: params.toolOverrides,
    logDiagnostics: false,
  });
  if (Object.keys(configuredServers.loaded.mcpServers).length === 0) {
    return undefined;
  }
  const capabilityProfile = await params.resolveCapabilityProfile();
  const mcpConfig = {
    workspaceDir: params.workspaceDir,
    cfg: params.config,
    toolOverrides: params.toolOverrides,
    toolDenylist: params.explicitToolDenylist,
  };
  const { loaded, safeServerNamesByServer } = loadSessionMcpConfig({
    ...mcpConfig,
    logDiagnostics: false,
  });
  if (Object.keys(loaded.mcpServers).length === 0) {
    return undefined;
  }
  const enabled = shouldCreateBundleMcpRuntimeForAttempt({
    toolsEnabled: true,
    disableTools: params.disableTools,
    toolsAllow: params.toolsAllow,
    resolveConfiguredMcpNamespaces: () =>
      Object.keys(params.config.mcp?.servers ?? {}).flatMap((name) => {
        const safeName = Object.hasOwn(loaded.mcpServers, name)
          ? safeServerNamesByServer.get(name)
          : undefined;
        return safeName ? [`${safeName}${TOOL_NAME_SEPARATOR}`] : [];
      }),
  });
  if (!enabled) {
    return undefined;
  }

  let materialized: BundleMcpToolRuntime;
  let requesterScoped: Awaited<
    ReturnType<typeof materializeRequesterScopedMcpToolsForHarnessRunCore>
  >;
  try {
    const acquisition = await acquireSessionMcpRuntime({
      ...mcpConfig,
      storeAdmission: params.storeAdmission,
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      agentId: params.agentId,
      agentDir: params.agentDir,
      // Shared servers only; requester-scoped servers follow below.
      requesterSenderId: undefined,
      agentAccountId: params.agentAccountId,
      messageChannel: params.messageChannel,
    });
    materialized = await materializeBundleMcpToolsForRun({
      ...acquisition,
      agentId: params.agentId,
    });
    try {
      requesterScoped = await materializeRequesterScopedMcpToolsForHarnessRunCore({
        storeAdmission: params.storeAdmission,
        workspaceDir: params.workspaceDir,
        cfg: params.config,
        toolOverrides: params.toolOverrides,
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
        agentId: params.agentId,
        agentDir: params.agentDir,
        requesterSenderId: params.senderId,
        agentAccountId: params.agentAccountId,
        messageChannel: params.messageChannel,
        reservedToolNames: materialized.tools.map((tool) => tool.name),
      });
    } catch (error) {
      await materialized.dispose();
      throw error;
    }

    const refusedServers = params.senderId
      ? []
      : [
          ...new Set(
            (requesterScoped?.tools ?? []).flatMap(
              (tool) => getPluginToolMeta(tool)?.mcp?.serverName ?? [],
            ),
          ),
        ];
    if (refusedServers.length > 0) {
      params.logInfo?.(
        `requester-scoped MCP servers stay listed but refuse calls on this turn because it has no verified sender: ${refusedServers.toSorted().join(", ")}`,
      );
    }

    const servers = {
      ...getAdvertisedScopedMcpCatalog(params.sessionId)?.servers,
      ...acquisition.runtime.peekCatalog()?.servers,
    };
    for (const tool of [...materialized.tools, ...(requesterScoped?.tools ?? [])]) {
      const serverName = getPluginToolMeta(tool)?.mcp?.serverName;
      if (serverName && Object.hasOwn(servers, serverName)) {
        setBundleMcpToolServerInstructions(tool, serverName, servers[serverName]?.instructions);
      }
    }
  } catch (error) {
    params.logWarn?.(`configured MCP servers unavailable for this loopback run: ${String(error)}`);
    return undefined;
  }

  if (materialized.restrictAppTools) {
    materialized.restrictAppTools(
      applyFinalEffectiveToolPolicy({
        bundledTools: applyEmbeddedAttemptToolsAllow(
          materialized.appTools ?? materialized.tools,
          params.toolsAllow,
          { toolMeta: (tool) => getPluginToolMeta(tool) },
        ),
        config: params.config,
        workspaceDir: params.workspaceDir,
        conversationCapabilityProfile: capabilityProfile,
        warn: (message) => params.logWarn?.(message),
      }),
    );
  }

  let owned = true;
  const dispose = async () => {
    await Promise.all([materialized.dispose(), requesterScoped?.dispose()]);
  };
  return {
    tools: [...materialized.tools, ...(requesterScoped?.tools ?? [])],
    takeCleanup: () => {
      owned = false;
      return dispose;
    },
    [Symbol.asyncDispose]: async () => {
      if (owned) {
        owned = false;
        await dispose();
      }
    },
  };
}
