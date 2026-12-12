import { TOOL_NAME_SEPARATOR } from "../../agents/agent-bundle-mcp-names.js";
import { runWithSessionMcpRequestSignal } from "../../agents/agent-bundle-mcp-request-context.js";
import { loadSessionMcpConfig } from "../../agents/agent-bundle-mcp-runtime-config.js";
import {
  acquireSessionMcpRuntime,
  materializeBundleMcpToolsForRun,
} from "../../agents/agent-bundle-mcp-tools.js";
import {
  profileMcpRequesterScope,
  readWebchatMcpRequester,
} from "../../agents/agent-bundle-mcp-webchat-requester.js";
import { resolveAgentDir } from "../../agents/agent-scope-config.js";
import {
  applyEmbeddedAttemptToolsAllow,
  shouldCreateBundleMcpRuntimeForAttempt,
} from "../../agents/embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { applyGatewayToolPolicy } from "../../agents/gateway-tool-policy.js";
import type { AnyAgentTool } from "../../agents/tools/common.js";
import type { SessionToolOverrides } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { logInfo } from "../../logger.js";
import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import type { ToolGrant } from "../../shared/tool-grant.js";

const MISSING_GATEWAY_ACTIONS_PREFIX = "Gateway tool policy requires tools.gatewayPolicy.actions.";

export type WorkerConfiguredMcpTools = {
  tools: AnyAgentTool[];
  appTools: AnyAgentTool[];
  restrictAppTools?: (allowedTools: readonly AnyAgentTool[]) => void;
  dispose: () => Promise<void>;
};

function configuredServerNames(config: OpenClawConfig | undefined): string[] {
  return Object.keys(config?.mcp?.servers ?? {});
}

function omittedForMissingGatewayActions(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(MISSING_GATEWAY_ACTIONS_PREFIX);
}

export function selectWorkerMcpAppGrant(
  appTools: readonly AnyAgentTool[],
  toolsAllow: ToolGrant | undefined,
): AnyAgentTool[] {
  return applyEmbeddedAttemptToolsAllow([...appTools], toolsAllow, {
    toolMeta: getPluginToolMeta,
  });
}

function admitWorkerMcpTools(tools: AnyAgentTool[], config: OpenClawConfig): AnyAgentTool[] {
  return tools.flatMap((tool) => {
    try {
      return applyGatewayToolPolicy([tool], config);
    } catch (error) {
      if (!omittedForMissingGatewayActions(error)) {
        throw error;
      }
      logInfo(
        `worker-mcp: omitting ${tool.name} because gateway policy allows it without an actions entry.`,
      );
      return [];
    }
  });
}

export async function loadWorkerConfiguredMcpTools(params: {
  config: OpenClawConfig | undefined;
  agentId: string;
  sessionId: string;
  sessionKey?: string;
  workspaceDir: string;
  agentDir?: string;
  toolsAllow?: ToolGrant;
  fixedListing?: boolean;
  toolOverrides?: Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny">;
  toolDenylist?: string[];
  explicitToolDenylist?: string[];
  requesterSenderId?: string | null;
  agentAccountId?: string | null;
  messageChannel?: string | null;
  senderIsOwner?: boolean;
  chatType?: string;
  reservedToolNames: readonly string[];
  signal?: AbortSignal;
}): Promise<WorkerConfiguredMcpTools | undefined> {
  const config = params.config;
  if (!config || configuredServerNames(config).length === 0) {
    return undefined;
  }
  const mcpConfig = {
    workspaceDir: params.workspaceDir,
    cfg: config,
    toolOverrides: params.toolOverrides,
    toolDenylist: params.toolDenylist,
    logDiagnostics: false as const,
  };
  let resolved: ReturnType<typeof loadSessionMcpConfig> | undefined;
  const resolveMcp = () => (resolved ??= loadSessionMcpConfig(mcpConfig));
  const allowed = shouldCreateBundleMcpRuntimeForAttempt({
    toolsEnabled: true,
    toolsAllow: params.fixedListing ? undefined : params.toolsAllow,
    resolveConfiguredMcpNamespaces: () => {
      const { loaded, safeServerNamesByServer } = resolveMcp();
      return configuredServerNames(config).flatMap((name) => {
        const safeName = Object.hasOwn(loaded.mcpServers, name)
          ? safeServerNamesByServer.get(name)
          : undefined;
        return safeName ? [`${safeName}${TOOL_NAME_SEPARATOR}`] : [];
      });
    },
  });
  if (!allowed || Object.keys(resolveMcp().loaded.mcpServers).length === 0) {
    return undefined;
  }
  if (!params.sessionId.trim()) {
    throw new Error("Worker turn has configured MCP servers but no session id.");
  }
  params.signal?.throwIfAborted();
  let connected: Awaited<ReturnType<typeof materializeBundleMcpToolsForRun>> | undefined;
  try {
    const webchatRequester = readWebchatMcpRequester({ sessionKey: params.sessionKey });
    const materialized = await runWithSessionMcpRequestSignal(params.signal, async () => {
      const lease = await acquireSessionMcpRuntime({
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
        agentId: params.agentId,
        workspaceDir: params.workspaceDir,
        agentDir: params.agentDir ?? resolveAgentDir(config, params.agentId),
        cfg: config,
        toolOverrides: params.toolOverrides,
        toolDenylist: params.toolDenylist,
        requesterSenderId: params.requesterSenderId,
        agentAccountId: params.agentAccountId,
        messageChannel: params.messageChannel,
        ...(webchatRequester && profileMcpRequesterScope(webchatRequester)),
        assertRequesterCurrent: webchatRequester?.assertCurrent,
      });
      return await materializeBundleMcpToolsForRun({
        ...lease,
        assertRequesterCurrent: webchatRequester?.assertCurrent,
        agentId: params.agentId,
        operatorConnect: {
          cfg: config,
          senderIsOwner: params.senderIsOwner,
          chatType: params.chatType,
          toolOverrides: params.toolOverrides,
          toolDenylist: params.explicitToolDenylist,
        },
        reservedToolNames: params.reservedToolNames,
      });
    });
    connected = materialized;
    if (params.signal?.aborted) {
      const abortError = params.signal.reason;
      await materialized.dispose();
      connected = undefined;
      throw abortError instanceof Error
        ? abortError
        : new Error("Worker MCP connection was cancelled.");
    }
    const tools = admitWorkerMcpTools(materialized.tools, config);
    const appTools = admitWorkerMcpTools(materialized.appTools ?? materialized.tools, config);
    connected = undefined;
    return {
      tools,
      appTools,
      restrictAppTools: materialized.restrictAppTools,
      dispose: () => materialized.dispose(),
    };
  } catch (error) {
    await connected?.dispose();
    throw error;
  }
}
