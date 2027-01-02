import { TOOL_NAME_SEPARATOR } from "../agents/agent-bundle-mcp-names.js";
import { loadSessionMcpConfig } from "../agents/agent-bundle-mcp-runtime-config.js";
import {
  wrapToolWithBeforeToolCallHook,
  type HookContext,
} from "../agents/agent-tools.before-tool-call.js";
import { mcpServerIdentifier } from "../agents/code-mode-namespaces.js";
import type { ResolvedConversationCapabilityProfile } from "../agents/conversation-capability-profile.js";
import { applyFinalEffectiveToolPolicy } from "../agents/embedded-agent-runner/effective-tool-policy.js";
import { applyEmbeddedToolGrant } from "../agents/embedded-agent-runner/run/attempt-tool-grant.js";
import { normalizeToolPolicyName } from "../agents/tool-policy.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { logWarn } from "../logger.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { type ToolGrant, toolGrantNames } from "../shared/tool-grant.js";
import { singleCronMcpServer } from "./script-lint.js";

export type CronScriptMcpTools = {
  surface: Promise<{ tools: AnyAgentTool[]; unavailable?: string }>;
  dispose: () => Promise<void>;
};

type AcquireCronScriptMcpToolsParams = {
  script: string;
  sessionId: string;
  sessionKey: string;
  agentId: string;
  config: OpenClawConfig;
  workspaceDir: string;
  agentDir: string;
  toolsAllow?: ToolGrant;
  capabilityProfile: ResolvedConversationCapabilityProfile;
  reservedToolNames: readonly string[];
  hookContext: HookContext;
};

export function acquireCronScriptMcpTools(
  params: AcquireCronScriptMcpToolsParams,
): CronScriptMcpTools | undefined {
  const allowed = (toolGrantNames(params.toolsAllow) ?? []).map(normalizeToolPolicyName);
  const explicitToolDenylist = params.capabilityProfile.policy.explicitToolDenylist;
  const { loaded, safeServerNamesByServer } = loadSessionMcpConfig({
    workspaceDir: params.workspaceDir,
    cfg: params.config,
    toolDenylist: explicitToolDenylist,
    logDiagnostics: false,
  });
  const prefixes = Array.from(safeServerNamesByServer, ([name, safeName]) => ({
    name,
    prefix: `${normalizeToolPolicyName(safeName)}${TOOL_NAME_SEPARATOR}`,
  })).toSorted((a, b) => b.prefix.length - a.prefix.length);
  const grantedServers = new Set<string>();
  for (const entry of allowed) {
    const server = prefixes.find(
      ({ prefix }) => entry.length > prefix.length && entry.startsWith(prefix),
    );
    if (server && Object.hasOwn(loaded.mcpServers, server.name)) {
      grantedServers.add(server.name);
    }
  }
  if (!grantedServers.size) {
    return undefined;
  }
  const target = singleCronMcpServer(params.script);
  const byIdentifier = new Map(
    Array.from(grantedServers, (name) => [
      mcpServerIdentifier(safeServerNamesByServer.get(name)!),
      name,
    ]),
  );
  const requested =
    target && byIdentifier.size === grantedServers.size ? byIdentifier.get(target) : undefined;
  const toolPrefix = (name: string) =>
    `${safeServerNamesByServer.get(name)!}${TOOL_NAME_SEPARATOR}`.toLowerCase();
  const requestedServer =
    requested &&
    Array.from(grantedServers).every(
      (name) =>
        name === requested ||
        (!toolPrefix(name).startsWith(toolPrefix(requested)) &&
          !toolPrefix(requested).startsWith(toolPrefix(name))),
    )
      ? requested
      : undefined;
  const mcpModule = import("../agents/agent-bundle-mcp-tools.js");
  const acquisition = mcpModule.then(async (mcp) => ({
    mcp,
    lease: await mcp.acquireSessionMcpRuntime({
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      workspaceDir: params.workspaceDir,
      agentDir: params.agentDir,
      cfg: params.config,
      includeServerNames: requestedServer ? new Set([requestedServer]) : grantedServers,
      toolDenylist: explicitToolDenylist,
    }),
  }));
  const materialization = acquisition.then(({ mcp, lease }) =>
    mcp.materializeBundleMcpToolsForRun({
      ...lease,
      awaitStartupRetry: requestedServer !== undefined,
      agentId: params.agentId,
      reservedToolNames: params.reservedToolNames,
    }),
  );
  const surface = materialization.then((materialized) => {
    const applyPolicy = (candidates: AnyAgentTool[]) =>
      applyFinalEffectiveToolPolicy({
        bundledTools: applyEmbeddedToolGrant(candidates, params.toolsAllow, {
          toolMeta: (tool) => getPluginToolMeta(tool),
        }),
        config: params.config,
        workspaceDir: params.workspaceDir,
        conversationCapabilityProfile: params.capabilityProfile,
        warn: (message) => logWarn(message),
      });
    materialized.restrictAppTools?.(applyPolicy(materialized.appTools ?? materialized.tools));
    return {
      tools: applyPolicy(materialized.tools).map((tool) =>
        wrapToolWithBeforeToolCallHook(tool, params.hookContext),
      ),
      unavailable: materialized.diagnostics
        ?.map(({ serverName, message }) => `MCP server "${serverName}" is unavailable: ${message}`)
        .join("; "),
    };
  });
  void surface.catch(() => undefined);
  return {
    surface,
    dispose: async () => {
      const acquired = await acquisition.catch(() => undefined);
      if (!acquired) {
        return;
      }
      await acquired.mcp.retireSessionMcpRuntime({
        sessionId: params.sessionId,
        reason: "cron-script-complete",
        onError: (error, sessionId) =>
          logWarn(`cron: failed to retire script MCP runtime ${sessionId}: ${String(error)}`),
      });
      const materialized = await materialization.catch(() => undefined);
      await materialized?.dispose();
    },
  };
}
