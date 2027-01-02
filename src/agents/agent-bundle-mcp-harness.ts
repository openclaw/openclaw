import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { SessionToolOverrides } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadMcpToolGrants, type McpToolGrant } from "../infra/exec-approvals-mcp.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { getPluginToolMeta, setPluginToolMeta } from "../plugins/tool-metadata.js";
import type { McpToolCatalog } from "./agent-bundle-mcp-catalog.types.js";
import {
  getAdvertisedScopedMcpCatalog,
  acquireRequesterScopedMcpRuntime,
  acquireSessionMcpRuntime,
  rememberAdvertisedScopedMcpCatalog,
  retireSessionMcpRuntime,
} from "./agent-bundle-mcp-manager-api.js";
import {
  buildBundleMcpToolsFromCatalog,
  materializeBundleMcpToolsForRun,
} from "./agent-bundle-mcp-materialize.js";
import {
  buildConfiguredRequesterConnectCatalog,
  mergeMcpConnectCatalog,
} from "./agent-bundle-mcp-requester-connect.js";
import { createMcpRunView } from "./agent-bundle-mcp-run-view.js";
import { loadSessionMcpConfig } from "./agent-bundle-mcp-runtime-config.js";
import {
  profileMcpRequesterScope,
  readWebchatMcpRequester,
} from "./agent-bundle-mcp-webchat-requester.js";
import type { CodexMcpServersConfig } from "./codex-mcp-config.types.js";
import {
  prepareConversationCapabilityProfile,
  type ConversationCapabilityProfileParams,
  type ResolvedConversationCapabilityProfile,
} from "./conversation-capability-profile.js";
import { resolveConversationToolPolicies } from "./conversation-tool-policy-pipeline.js";
import { applyFinalEffectiveToolPolicy } from "./embedded-agent-runner/effective-tool-policy.js";
import { applyEmbeddedAttemptToolsAllow } from "./embedded-agent-runner/run/attempt-tool-construction-plan.js";
import {
  formatMcpCodexApprovalRemedy,
  requiresMcpCodexToolApproval,
  resolveProjectedMcpCodexToolApprovalMode,
} from "./mcp-codex-tool-approval.js";
import { partitionMcpServersByConnectionScope } from "./mcp-connection-resolver.js";
import { isToolAllowedByPolicies } from "./tool-policy-match.js";
import type { ToolPolicyFilterEvent } from "./tool-policy-pipeline.js";
import { TOOL_SEARCH_CONTROL_TOOL_NAMES } from "./tool-search-protocol.js";
import type { AnyAgentTool } from "./tools/common.js";

type RequesterScopedHarnessMcpTools = {
  tools: AnyAgentTool[];
  allowsToolSearch?: boolean;
  advertisedTools: AnyAgentTool[];
  dispose: () => Promise<void>;
};

type StaticHarnessMcpTools = {
  tools: AnyAgentTool[];
  allowsToolSearch?: boolean;
  interactiveToolNames?: ReadonlySet<string>;
  diagnosticNotice?: string;
  dispose: () => Promise<void>;
};

type InteractiveConfiguredMcpApprovalRequest = {
  signal?: AbortSignal;
  safeToolName: string;
  toolCallId: string;
  serverName: string;
  toolName: string;
  mode: "auto" | "prompt";
  isActive: () => boolean;
};

async function loadConfiguredMcpToolGrants(
  cfg: OpenClawConfig | undefined,
  agentId: string | undefined,
): Promise<readonly McpToolGrant[]> {
  const servers = cfg?.mcp?.servers ?? {};
  if (!agentId || Object.keys(servers).length === 0) {
    return [];
  }
  return (await loadMcpToolGrants(agentId)).filter((grant) => Object.hasOwn(servers, grant.server));
}

function applyConfiguredMcpApproval(
  tools: readonly AnyAgentTool[],
  options: {
    fullPermission: boolean;
    projectedMcpServers?: CodexMcpServersConfig;
    grants?: readonly McpToolGrant[];
    requestApproval?: (params: InteractiveConfiguredMcpApprovalRequest) => Promise<void>;
    interactiveToolNames?: Set<string>;
    onOmitted?: (message: string) => void;
  },
): AnyAgentTool[] {
  return tools.flatMap((tool) => {
    const mcp = getPluginToolMeta(tool)?.mcp;
    if (mcp?.operation !== "tool" || mcp.oauthConnectBootstrap === true) {
      return [tool];
    }
    const projectedMode = resolveProjectedMcpCodexToolApprovalMode(
      mcp.serverName,
      {},
      options.projectedMcpServers?.[mcp.serverName],
      mcp.toolName,
    );
    const mode = projectedMode ?? mcp.codexApproval?.mode;
    if (
      !requiresMcpCodexToolApproval({
        ...mcp.codexApproval,
        mode,
        fullPermission: options.fullPermission,
      })
    ) {
      return [tool];
    }
    const approvalMode = mode === "prompt" ? "prompt" : "auto";
    const requestApproval = options.requestApproval;
    if (!requestApproval) {
      options.onOmitted?.(
        `${mcp.serverName}/${mcp.toolName}: requires interactive Codex approval (${approvalMode}); ${formatMcpCodexApprovalRemedy(mcp.serverName)}`,
      );
      return [];
    }
    options.interactiveToolNames?.add(tool.name);
    if (
      approvalMode === "auto" &&
      options.grants?.some(
        (grant) => grant.server === mcp.serverName && grant.tool === mcp.toolName,
      )
    ) {
      return [tool];
    }
    const meta = getPluginToolMeta(tool)!;
    const execute = tool.execute;
    const guarded = {
      ...tool,
      execute: async (
        toolCallId: string,
        params: unknown,
        signal?: AbortSignal,
        onUpdate?: Parameters<AnyAgentTool["execute"]>[3],
      ) => {
        let active = true;
        try {
          await requestApproval({
            signal,
            safeToolName: tool.name,
            toolCallId,
            serverName: mcp.serverName,
            toolName: mcp.toolName,
            mode: approvalMode,
            isActive: () => active,
          });
          return await execute(toolCallId, params, signal, onUpdate);
        } finally {
          active = false;
        }
      },
    } satisfies AnyAgentTool;
    setPluginToolMeta(guarded, meta);
    return [guarded];
  });
}

type MaterializeRequesterScopedMcpToolsForHarnessRunParams = {
  storeAdmission?: object;
  sessionId: string;
  sessionKey?: string;
  agentId?: string;
  workspaceDir: string;
  agentDir?: string;
  cfg?: OpenClawConfig;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  metadata?: PluginMetadataSnapshot;
  toolOverrides?: Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny">;
  requesterSenderId?: string | null;
  agentAccountId?: string | null;
  messageChannel?: string | null;
  reservedToolNames?: Iterable<string>;
  toolsAllow?: string[];
  conversationCapabilityProfile?: ResolvedConversationCapabilityProfile;
  policyContext?: Omit<ConversationCapabilityProfileParams, "runtimeToolAllowlist">;
  autoApproveCodexAppServerApprovals?: boolean;
  requestInteractiveCodexApproval?: (
    params: InteractiveConfiguredMcpApprovalRequest,
  ) => Promise<void>;
  warn?: (message: string) => void;
};

function notConnectedToolResult(serverName: string, toolName: string, hasRequester: boolean) {
  const message = hasRequester
    ? `Requester has not connected MCP server "${serverName}" (tool "${toolName}") for this turn.`
    : `MCP server "${serverName}" (tool "${toolName}") connects with each user's own account, ` +
      "and this turn has no verified user (for example a scheduled run, a subagent or a completion). " +
      "No other account is used. Ask the user to request this in their own message.";
  return {
    content: [{ type: "text" as const, text: message }],
    details: {
      status: "error" as const,
      error: message,
      mcpServer: serverName,
      mcpTool: toolName,
    },
  };
}

function buildSenderlessConnectCatalog(
  params: MaterializeRequesterScopedMcpToolsForHarnessRunParams,
): McpToolCatalog | undefined {
  const { loaded, safeServerNamesByServer } = loadSessionMcpConfig({
    workspaceDir: params.workspaceDir,
    cfg: params.cfg,
    manifestRegistry: params.manifestRegistry,
    toolOverrides: params.toolOverrides,
    logDiagnostics: false,
  });
  return buildConfiguredRequesterConnectCatalog({
    serverNames: partitionMcpServersByConnectionScope(loaded.mcpServers).oauthRequesterServerNames,
    mcpServers: loaded.mcpServers,
    safeServerNamesByServer,
  });
}

async function resolveHarnessCapabilityProfile(
  params: MaterializeRequesterScopedMcpToolsForHarnessRunParams,
) {
  return (
    params.conversationCapabilityProfile ??
    (params.policyContext
      ? prepareConversationCapabilityProfile({
          ...params.policyContext,
          runtimeToolAllowlist: params.toolsAllow,
        })
      : undefined)
  );
}

function allowsToolSearch(capabilityProfile?: ResolvedConversationCapabilityProfile) {
  if (!capabilityProfile) {
    return true;
  }
  const controls = [...TOOL_SEARCH_CONTROL_TOOL_NAMES];
  const policies = resolveConversationToolPolicies({
    capabilityProfile,
    additionalProfileAllow: controls,
  });
  const limits = Object.values(policies);
  return controls.every((name) => isToolAllowedByPolicies(name, limits));
}

function applyHarnessToolPolicy(
  tools: AnyAgentTool[],
  params: MaterializeRequesterScopedMcpToolsForHarnessRunParams & {
    onFilter?: (event: ToolPolicyFilterEvent) => void;
  },
): AnyAgentTool[] {
  if (tools.length === 0) {
    return tools;
  }
  const allowed = applyEmbeddedAttemptToolsAllow(tools, params.toolsAllow, {
    toolMeta: (tool) => getPluginToolMeta(tool),
  });
  const profile = params.conversationCapabilityProfile;
  if (!profile) {
    return allowed;
  }
  return applyFinalEffectiveToolPolicy({
    bundledTools: allowed,
    config: params.policyContext?.config ?? params.cfg,
    conversationCapabilityProfile: profile,
    warn: params.warn ?? (() => undefined),
    onFilter: params.onFilter,
  });
}

export async function materializeStaticMcpToolsForHarnessRunCore(
  params: Omit<
    MaterializeRequesterScopedMcpToolsForHarnessRunParams,
    "requesterSenderId" | "agentAccountId" | "messageChannel"
  > & {
    projectedMcpServers?: CodexMcpServersConfig;
    retireSessionRuntimeAfterDispose?: boolean;
  },
): Promise<StaticHarnessMcpTools> {
  const conversationCapabilityProfile = await resolveHarnessCapabilityProfile(params);
  const acquisition = await acquireSessionMcpRuntime({
    storeAdmission: params.storeAdmission,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    agentId: params.agentId ?? conversationCapabilityProfile?.agentId,
    workspaceDir: params.workspaceDir,
    agentDir: params.agentDir,
    cfg: params.cfg,
    manifestRegistry: params.manifestRegistry,
    toolOverrides: params.toolOverrides,
    toolDenylist: conversationCapabilityProfile?.policy.explicitToolDenylist,
  });
  const retireSnapshotRuntime = params.retireSessionRuntimeAfterDispose
    ? async () => {
        await retireSessionMcpRuntime({
          sessionId: params.sessionId,
          reason: "scheduled-authority-snapshot-complete",
        });
      }
    : undefined;
  const liveRuntime = await materializeBundleMcpToolsForRun({
    ...acquisition,
    agentId: params.agentId,
    operatorConnect: params.cfg
      ? {
          cfg: params.cfg,
          metadata: params.metadata,
          senderIsOwner:
            params.policyContext?.senderIsOwner ?? conversationCapabilityProfile?.sender.isOwner,
          chatType: params.policyContext?.chatType,
          toolOverrides: params.toolOverrides,
          toolDenylist: conversationCapabilityProfile?.policy.explicitToolDenylist,
        }
      : undefined,
    reservedToolNames: params.reservedToolNames,
    ...(retireSnapshotRuntime ? { disposeRuntime: retireSnapshotRuntime } : {}),
  });
  try {
    const omissions: string[] = [];
    const policyParams = {
      ...params,
      conversationCapabilityProfile,
      onFilter: (event: ToolPolicyFilterEvent) => {
        const omittedCount = event.before.length - event.after.length;
        if (omittedCount > 0 && event.step.source?.kind !== "config") {
          omissions.push(
            `${event.step.label}: ${omittedCount} configured MCP tool(s) omitted by policy`,
          );
        }
      },
    };
    const fullPermission = params.autoApproveCodexAppServerApprovals === true;
    const policyTools = applyHarnessToolPolicy(liveRuntime.tools, policyParams);
    const projectedApproval = params.projectedMcpServers
      ? { projectedMcpServers: params.projectedMcpServers }
      : {};
    const interactiveToolNames = new Set<string>();
    const allowed = applyConfiguredMcpApproval(policyTools, {
      interactiveToolNames,
      fullPermission,
      ...projectedApproval,
      ...(params.requestInteractiveCodexApproval
        ? {
            requestApproval: params.requestInteractiveCodexApproval,
            grants: await loadConfiguredMcpToolGrants(params.cfg, params.agentId),
          }
        : {}),
      onOmitted: (message) => omissions.push(message),
    });
    liveRuntime.restrictAppTools?.(
      applyConfiguredMcpApproval(
        applyHarnessToolPolicy(liveRuntime.appTools ?? liveRuntime.tools, policyParams),
        {
          fullPermission,
          ...projectedApproval,
          ...(params.requestInteractiveCodexApproval
            ? {}
            : { onOmitted: (message: string) => omissions.push(message) }),
        },
      ),
    );
    const messages = [
      ...(liveRuntime.diagnostics ?? []).map(
        (diagnostic) => `${diagnostic.serverName}: ${diagnostic.message}`,
      ),
      ...omissions,
    ];
    const runLabel = params.requestInteractiveCodexApproval ? "this run" : "this scheduled run";
    const bounded = [...new Set(messages)]
      .map((message) => truncateUtf16Safe(message.replaceAll(/\s+/g, " ").trim(), 180))
      .filter(Boolean)
      .slice(0, 4);
    const diagnosticNotice =
      bounded.length > 0
        ? `Configured MCP is incomplete for ${runLabel}: ${bounded.join("; ")}. ` +
          "Do not claim MCP-backed work succeeded; report this blocker to the operator."
        : undefined;
    return {
      tools: allowed,
      allowsToolSearch: allowsToolSearch(conversationCapabilityProfile),
      ...(interactiveToolNames.size ? { interactiveToolNames } : {}),
      ...(diagnosticNotice ? { diagnosticNotice } : {}),
      dispose: liveRuntime.dispose,
    };
  } catch (error) {
    await liveRuntime.dispose();
    throw error;
  }
}

export async function materializeRequesterScopedMcpToolsForHarnessRunCore(
  params: MaterializeRequesterScopedMcpToolsForHarnessRunParams,
): Promise<RequesterScopedHarnessMcpTools | undefined> {
  const webchatRequester = readWebchatMcpRequester(params);
  let closed = false;
  const assertRequesterCurrent =
    webchatRequester &&
    (() => {
      if (closed) {
        throw new Error("Requester MCP harness view has been released.");
      }
      webchatRequester.assertCurrent();
    });
  const policyParams = {
    ...params,
    conversationCapabilityProfile: await resolveHarnessCapabilityProfile(params),
  };
  const scopedRuntimeHandle = await acquireRequesterScopedMcpRuntime({
    storeAdmission: params.storeAdmission,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    agentId: params.agentId ?? policyParams.conversationCapabilityProfile?.agentId,
    workspaceDir: params.workspaceDir,
    agentDir: params.agentDir,
    cfg: params.cfg,
    manifestRegistry: params.manifestRegistry,
    toolOverrides: params.toolOverrides,
    requesterSenderId: params.requesterSenderId,
    agentAccountId: params.agentAccountId,
    messageChannel: params.messageChannel,
    ...(webchatRequester && profileMcpRequesterScope(webchatRequester)),
    assertRequesterCurrent,
    toolDenylist: policyParams.conversationCapabilityProfile?.policy.explicitToolDenylist,
  });
  const scopedRuntime = scopedRuntimeHandle?.runtime;

  let liveRuntime: Awaited<ReturnType<typeof materializeBundleMcpToolsForRun>> | undefined;
  let liveCatalog: McpToolCatalog | undefined;
  try {
    if (scopedRuntime) {
      liveRuntime = await materializeBundleMcpToolsForRun({
        runtime: scopedRuntime,
        releaseLease: scopedRuntimeHandle?.releaseLease,
        assertRequesterCurrent,
        agentId: params.agentId,
        reservedToolNames: params.reservedToolNames,
      });
      const view = createMcpRunView(scopedRuntime, assertRequesterCurrent);
      liveCatalog = view.peekCatalog() ?? (await view.getCatalog());
      assertRequesterCurrent?.();
      if (liveCatalog.tools.length > 0 && scopedRuntimeHandle) {
        rememberAdvertisedScopedMcpCatalog(scopedRuntimeHandle, liveCatalog);
      }
    }

    const hasRequester =
      webchatRequester !== undefined ||
      normalizeOptionalString(params.requesterSenderId) !== undefined;
    const baseAdvertisedCatalog =
      getAdvertisedScopedMcpCatalog(webchatRequester?.sessionId ?? params.sessionId) ?? liveCatalog;
    const advertisedCatalog = baseAdvertisedCatalog
      ? mergeMcpConnectCatalog(baseAdvertisedCatalog, scopedRuntime?.requesterConnect)
      : hasRequester
        ? undefined
        : buildSenderlessConnectCatalog(params);
    if (!advertisedCatalog || advertisedCatalog.tools.length === 0) {
      closed = true;
      await liveRuntime?.dispose();
      return undefined;
    }

    const reservedToolNames = params.reservedToolNames
      ? Array.from(params.reservedToolNames)
      : undefined;
    const requesterConnect =
      scopedRuntime && createMcpRunView(scopedRuntime, assertRequesterCurrent).requesterConnect;
    const advertisedTools = buildBundleMcpToolsFromCatalog({
      catalog: advertisedCatalog,
      reservedToolNames,
      createExecute: (tool) =>
        requesterConnect?.createExecute(tool.serverName) ??
        (async () => notConnectedToolResult(tool.serverName, tool.toolName, hasRequester)),
    });
    const liveByName = new Map((liveRuntime?.tools ?? []).map((tool) => [tool.name, tool]));
    const tools = advertisedTools.map((tool) => liveByName.get(tool.name) ?? tool);

    const filteredTools = applyHarnessToolPolicy(tools, policyParams);
    const filteredAdvertised = applyHarnessToolPolicy(advertisedTools, policyParams);
    const executableTools = params.requestInteractiveCodexApproval
      ? applyConfiguredMcpApproval(filteredTools, {
          fullPermission: params.autoApproveCodexAppServerApprovals === true,
          requestApproval: params.requestInteractiveCodexApproval,
        })
      : filteredTools;

    return {
      tools: executableTools,
      allowsToolSearch: allowsToolSearch(policyParams.conversationCapabilityProfile),
      advertisedTools: filteredAdvertised,
      dispose: async () => {
        closed = true;
        await liveRuntime?.dispose();
      },
    };
  } catch (error) {
    closed = true;
    await liveRuntime?.dispose();
    throw error;
  }
}
