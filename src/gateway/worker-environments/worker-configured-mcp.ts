/**
 * Configured MCP for a cloud worker turn.
 *
 * The embedded runner and the CLI harness already turn `mcp.servers` into
 * tools. A worker turn runs its model in the sandbox, so the client has to
 * stay in this Gateway process: the worker receives tool definitions, and
 * the server credential never crosses into the sandbox.
 */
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

const MISSING_GATEWAY_ACTIONS_PREFIX = "Gateway tool policy requires tools.gatewayPolicy.actions.";

export type WorkerConfiguredMcpTools = {
  tools: AnyAgentTool[];
  /** Model tools plus App-only tools, before this turn's execution filter. */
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

/** Names an App may call. A fixed listing keeps refused tools visible; this drops them. */
export function selectWorkerMcpAppGrant(
  appTools: readonly AnyAgentTool[],
  toolsAllow: string[] | undefined,
): AnyAgentTool[] {
  return applyEmbeddedAttemptToolsAllow([...appTools], toolsAllow, {
    toolMeta: getPluginToolMeta,
  });
}

/**
 * Gateway policy still fails the turn when a core tool is allowed without an
 * actions entry. A configured MCP tool with the same gap is omitted so one
 * free-form `action` field cannot drop the rest of the server.
 */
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

/**
 * Connects configured MCP servers for one worker turn and returns their tools.
 * Undefined when this turn has no servers to connect. The caller disposes the
 * runtime when the turn ends. Acquisition and materialization failures release
 * the runtime and reject.
 */
export async function loadWorkerConfiguredMcpTools(params: {
  config: OpenClawConfig | undefined;
  agentId: string;
  sessionId: string;
  sessionKey?: string;
  workspaceDir: string;
  agentDir?: string;
  toolsAllow?: string[];
  /** A fixed session lists MCP tools on every turn. The caller gates execution. */
  fixedListing?: boolean;
  toolOverrides?: Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny">;
  /** Session denylist for a fixed listing, otherwise the turn's explicit denylist. */
  toolDenylist?: string[];
  /** Turn denylist for the operator connect surface, including on a fixed listing. */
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
