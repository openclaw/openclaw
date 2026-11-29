import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { SessionToolOverrides } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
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
import { copyAgentToolMetadata } from "./agent-tool-metadata.js";
import type { CodexMcpServersConfig } from "./codex-mcp-config.types.js";
import {
  prepareConversationCapabilityProfile,
  type ConversationCapabilityProfileParams,
  type ResolvedConversationCapabilityProfile,
} from "./conversation-capability-profile.js";
import { applyFinalEffectiveToolPolicy } from "./embedded-agent-runner/effective-tool-policy.js";
import { applyEmbeddedAttemptToolsAllow } from "./embedded-agent-runner/run/attempt-tool-construction-plan.js";
import {
  formatMcpCodexApprovalRemedy,
  requiresMcpCodexToolApproval,
  resolveProjectedMcpCodexToolApprovalMode,
} from "./mcp-codex-tool-approval.js";
import { partitionMcpServersByConnectionScope } from "./mcp-connection-resolver.js";
import type { ToolPolicyFilterEvent } from "./tool-policy-pipeline.js";
import type { AnyAgentTool } from "./tools/common.js";

type RequesterScopedHarnessMcpTools = {
  /** Executable tools for this turn (live binding or not-connected stubs). */
  tools: AnyAgentTool[];
  /**
   * Session-stable advertised tool surface for dynamic-tool fingerprints.
   * Identical for every sender once the session has observed a scoped catalog.
   */
  advertisedTools: AnyAgentTool[];
  dispose: () => Promise<void>;
};

type StaticHarnessMcpTools = {
  tools: AnyAgentTool[];
  /** Bounded model/operator warning when configured servers or final policy were incomplete. */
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

function applyConfiguredMcpApproval(
  tools: readonly AnyAgentTool[],
  options: {
    fullPermission: boolean;
    projectedMcpServers?: CodexMcpServersConfig;
    requestApproval?: (params: InteractiveConfiguredMcpApprovalRequest) => Promise<void>;
    onOmitted?: (message: string) => void;
  },
): AnyAgentTool[] {
  return tools.flatMap((tool) => {
    const mcp = getPluginToolMeta(tool)?.mcp;
    // Only the trusted requester OAuth sign-in bootstrap is exempt — identified by
    // provenance, never by tool name, so a real server capability named "connect"
    // stays behind the per-call approval gate.
    if (mcp?.operation !== "tool" || mcp.oauthConnectBootstrap === true) {
      return [tool];
    }
    // This harness owns the tool's MCP approval; the shared before-tool-call gate leaves it alone.
    const meta = { ...getPluginToolMeta(tool)!, mcp: { ...mcp, harnessApproval: true as const } };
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
      const owned = copyAgentToolMetadata(tool, { ...tool });
      setPluginToolMeta(owned, meta);
      return [owned];
    }
    const approvalMode = mode === "prompt" ? "prompt" : "auto";
    const requestApproval = options.requestApproval;
    if (!requestApproval) {
      options.onOmitted?.(
        `${mcp.serverName}/${mcp.toolName}: requires interactive Codex approval (${approvalMode}); ${formatMcpCodexApprovalRemedy(mcp.serverName)}`,
      );
      return [];
    }
    const execute = tool.execute;
    const guarded = {
      ...tool,
      execute: async (
        toolCallId: string,
        params: unknown,
        signal?: AbortSignal,
        onUpdate?: Parameters<AnyAgentTool["execute"]>[3],
      ) => {
        // Dynamic tools bypass Codex's native MCP gate. Keep the exact call live
        // while host approval is pending, then run its original executor once.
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
  /** Private host-issued carrier for a committed session store. */
  storeAdmission?: object;
  sessionId: string;
  sessionKey?: string;
  agentId?: string;
  workspaceDir: string;
  agentDir?: string;
  cfg?: OpenClawConfig;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
  metadata?: PluginMetadataSnapshot;
  isTurnTainted?: () => boolean;
  toolOverrides?: Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny">;
  requesterSenderId?: string | null;
  agentAccountId?: string | null;
  messageChannel?: string | null;
  reservedToolNames?: Iterable<string>;
  toolsAllow?: string[];
  /** When set, applies the same final effective tool policy as the embedded runner. */
  conversationCapabilityProfile?: ResolvedConversationCapabilityProfile;
  /** Builds a capability profile when conversationCapabilityProfile is omitted. */
  policyContext?: Omit<ConversationCapabilityProfileParams, "runtimeToolAllowlist">;
  /** Exact established Codex yolo predicate; no other profile bypasses approval metadata. */
  autoApproveCodexAppServerApprovals?: boolean;
  /** Interactive turns request approval before the original MCP executor runs. */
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

/** Lists the same sign-in tools a requester sees, so senderless turns keep one catalog. */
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

/**
 * Materialize static configured MCP for a Codex harness turn.
 * No requester identity is accepted here, so requester resolvers stay unreachable.
 */
export async function materializeStaticMcpToolsForHarnessRunCore(
  params: Omit<
    MaterializeRequesterScopedMcpToolsForHarnessRunParams,
    "requesterSenderId" | "agentAccountId" | "messageChannel"
  > & {
    /** Prepared native projection carries exact persisted per-tool approval grants. */
    projectedMcpServers?: CodexMcpServersConfig;
    /** Mutation-only probes retire their isolated runtime after the snapshot. */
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
          isTurnTainted: params.isTurnTainted,
          toolOverrides: params.toolOverrides,
          toolDenylist: conversationCapabilityProfile?.policy.explicitToolDenylist,
        }
      : undefined,
    reservedToolNames: params.reservedToolNames,
    ...(retireSnapshotRuntime ? { disposeRuntime: retireSnapshotRuntime } : {}),
  });
  try {
    // Explicit configured tool exclusions define the expected catalog. Only unexpected
    // omissions make that catalog incomplete.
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
    const allowed = applyConfiguredMcpApproval(policyTools, {
      fullPermission,
      ...projectedApproval,
      ...(params.requestInteractiveCodexApproval
        ? { requestApproval: params.requestInteractiveCodexApproval }
        : {}),
      onOmitted: (message) => omissions.push(message),
    });
    // App views outlive this attempt, so bind their callable surface to the
    // same complete catalog and final policy before any model tool can mint one.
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
      ...(diagnosticNotice ? { diagnosticNotice } : {}),
      dispose: liveRuntime.dispose,
    };
  } catch (error) {
    await liveRuntime.dispose();
    throw error;
  }
}

/**
 * Materialize requester-scoped MCP tools for a harness run (e.g. Codex dynamic tools).
 * Updates the session advertised-catalog cache when a requester resolves a catalog.
 * Before any requester resolves in the session, returns undefined (nothing to advertise).
 */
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
    // Live tools supply execution; advertised catalog supplies the stable name/schema surface.
    const tools = advertisedTools.map((tool) => liveByName.get(tool.name) ?? tool);

    const filteredTools = applyHarnessToolPolicy(tools, policyParams);
    const filteredAdvertised = applyHarnessToolPolicy(advertisedTools, policyParams);
    // Requester-scoped tools run as dynamic tools, so every prompt-required MCP
    // call passes the same per-call approval gate as the configured path before
    // the bridge dispatches it — whenever the caller provides an approval
    // channel. OpenClaw's own requester turns always provide one. Callers that
    // pass no approval callback keep their pre-gate behavior: tools stay
    // registered on both surfaces and dispatch ungated, so a caller's tool
    // surface never silently loses availability across upgrades.
    const executableTools = params.requestInteractiveCodexApproval
      ? applyConfiguredMcpApproval(filteredTools, {
          fullPermission: params.autoApproveCodexAppServerApprovals === true,
          requestApproval: params.requestInteractiveCodexApproval,
        })
      : filteredTools;

    return {
      tools: executableTools,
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
