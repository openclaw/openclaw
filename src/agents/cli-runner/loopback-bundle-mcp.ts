import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import type { ToolGrant } from "../../shared/tool-grant.js";
import { materializeRequesterScopedMcpToolsForHarnessRunCore } from "../agent-bundle-mcp-harness.js";
import { setBundleMcpToolServerInstructions } from "../agent-bundle-mcp-instructions.js";
import { getAdvertisedScopedMcpCatalog } from "../agent-bundle-mcp-manager-api.js";
import { TOOL_NAME_SEPARATOR } from "../agent-bundle-mcp-names.js";
import { loadSessionMcpConfig } from "../agent-bundle-mcp-runtime-config.js";
import {
  acquireSessionMcpRuntime,
  materializeBundleMcpToolsForRun,
} from "../agent-bundle-mcp-tools.js";
import type { BundleMcpToolRuntime } from "../agent-bundle-mcp-types.js";
import { applyFinalEffectiveToolPolicy } from "../embedded-agent-runner/effective-tool-policy.js";
import {
  applyEmbeddedAttemptToolsAllow,
  shouldCreateBundleMcpRuntimeForAttempt,
} from "../embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { restrictScribeMcpToolOverrides, scribeMcpToolAllowed } from "../knowledge-scribe-scope.js";
import type { AnyAgentTool } from "../tools/common.js";
import { cliBackendLog } from "./log.js";
import type { resolveCliNativeMcpPolicy } from "./prepare-mcp.js";
import type { RunCliAgentParams } from "./types.js";

type CliCapabilityProfile = Awaited<ReturnType<typeof resolveCliNativeMcpPolicy>>;

export type CliLoopbackBundleMcp = {
  tools: readonly AnyAgentTool[];
  takeCleanup: () => () => Promise<void>;
  [Symbol.asyncDispose]: () => Promise<void>;
};

export async function prepareCliLoopbackBundleMcp(params: {
  run: RunCliAgentParams;
  storeAdmission?: object;
  config: OpenClawConfig;
  workspaceDir: string;
  agentId: string;
  agentDir: string;
  resolveCapabilityProfile: () => Promise<CliCapabilityProfile>;
  runtimeToolsAllow?: ToolGrant;
}): Promise<CliLoopbackBundleMcp | undefined> {
  const { run } = params;
  if (!run.sessionId) {
    return undefined;
  }
  const configuredServers = loadSessionMcpConfig({
    workspaceDir: params.workspaceDir,
    cfg: params.config,
    toolOverrides: run.toolOverrides,
    logDiagnostics: false,
  });
  if (Object.keys(configuredServers.loaded.mcpServers).length === 0) {
    return undefined;
  }
  const capabilityProfile = await params.resolveCapabilityProfile();
  const toolOverrides = restrictScribeMcpToolOverrides(
    run.toolBindings?.scribeReaders,
    configuredServers.loaded,
    run.toolOverrides,
  );
  const mcpConfig = {
    workspaceDir: params.workspaceDir,
    cfg: params.config,
    toolOverrides,
    toolDenylist: capabilityProfile.policy.explicitToolDenylist,
  };
  const { loaded, safeServerNamesByServer } = loadSessionMcpConfig({
    ...mcpConfig,
    logDiagnostics: false,
  });
  if (Object.keys(loaded.mcpServers).length === 0) {
    return undefined;
  }
  const toolsAllow = params.runtimeToolsAllow ?? run.cliToolAvailability?.openClaw;
  const enabled = shouldCreateBundleMcpRuntimeForAttempt({
    toolsEnabled: true,
    disableTools: run.disableTools,
    toolsAllow,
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
      sessionId: run.sessionId,
      sessionKey: run.sessionKey,
      agentId: params.agentId,
      agentDir: params.agentDir,
      requesterSenderId: undefined,
      agentAccountId: run.agentAccountId,
      messageChannel: run.messageChannel ?? run.messageProvider,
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
        toolOverrides,
        toolBindings: run.toolBindings,
        sessionId: run.sessionId,
        sessionKey: run.sessionKey,
        agentId: params.agentId,
        agentDir: params.agentDir,
        requesterSenderId: run.senderId,
        agentAccountId: run.agentAccountId,
        messageChannel: run.messageChannel ?? run.messageProvider,
        reservedToolNames: materialized.tools.map((tool) => tool.name),
      });
    } catch (error) {
      await materialized.dispose();
      throw error;
    }
    const refusedServers = run.senderId
      ? []
      : [
          ...new Set(
            (requesterScoped?.tools ?? []).flatMap(
              (tool) => getPluginToolMeta(tool)?.mcp?.serverName ?? [],
            ),
          ),
        ];
    if (refusedServers.length > 0) {
      cliBackendLog.info(
        `requester-scoped MCP servers stay listed but refuse calls on this turn because it has no verified sender: ${refusedServers.toSorted().join(", ")}`,
      );
    }
    const servers = {
      ...getAdvertisedScopedMcpCatalog(run.sessionId)?.servers,
      ...acquisition.runtime.peekCatalog()?.servers,
    };
    for (const tool of [...materialized.tools, ...(requesterScoped?.tools ?? [])]) {
      const serverName = getPluginToolMeta(tool)?.mcp?.serverName;
      if (serverName && Object.hasOwn(servers, serverName)) {
        setBundleMcpToolServerInstructions(tool, serverName, servers[serverName]?.instructions);
      }
    }
  } catch (error) {
    cliBackendLog.warn(`configured MCP servers unavailable for this CLI run: ${String(error)}`);
    return undefined;
  }
  if (materialized.restrictAppTools) {
    materialized.restrictAppTools(
      applyFinalEffectiveToolPolicy({
        bundledTools: applyEmbeddedAttemptToolsAllow(
          (materialized.appTools ?? materialized.tools).filter((tool) =>
            scribeMcpToolAllowed(run.toolBindings?.scribeReaders, getPluginToolMeta(tool)?.mcp),
          ),
          toolsAllow,
          { toolMeta: (tool) => getPluginToolMeta(tool) },
        ),
        config: params.config,
        workspaceDir: params.workspaceDir,
        conversationCapabilityProfile: capabilityProfile,
        warn: (message) => cliBackendLog.warn(message),
      }),
    );
  }
  let owned = true;
  const dispose = async () => {
    await Promise.all([materialized.dispose(), requesterScoped?.dispose()]);
  };
  return {
    tools: [...materialized.tools, ...(requesterScoped?.tools ?? [])].filter((tool) =>
      scribeMcpToolAllowed(run.toolBindings?.scribeReaders, getPluginToolMeta(tool)?.mcp),
    ),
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
