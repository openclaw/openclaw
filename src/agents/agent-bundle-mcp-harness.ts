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
import { assignSafeServerNames } from "./agent-bundle-mcp-names.js";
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
import {
  hasVerifiedCronCreatorSelection,
  isFiniteCronCreatorSelection,
} from "./tools/cron-tool-creator-cap.js";
import type { CronCreatorToolAllowlistEntry } from "./tools/cron-tool.types.js";

type RequesterScopedHarnessMcpTools = {
  tools: AnyAgentTool[];
  advertisedTools: AnyAgentTool[];
  dispose: () => Promise<void>;
};

export type ScheduledMcpNoticeDetails = {
  notice: string;
  failedTools: string[];
  failedSafeServers: string[];
  runtimeWide: boolean;
};

type StaticHarnessMcpTools = {
  tools: AnyAgentTool[];
  interactiveToolNames?: ReadonlySet<string>;
  diagnosticNotice?: string;
  scheduledNotice?: (
    selection: readonly string[],
    entries: readonly CronCreatorToolAllowlistEntry[],
  ) => string | undefined;
  scheduledNoticeDetails?: (
    selection: readonly string[],
    entries: readonly CronCreatorToolAllowlistEntry[],
  ) => ScheduledMcpNoticeDetails | undefined;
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
    onOmitted?: (message: string, toolName?: string) => void;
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
        tool.name,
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

function applyHarnessToolPolicy(
  tools: AnyAgentTool[],
  params: MaterializeRequesterScopedMcpToolsForHarnessRunParams & {
    onFilter?: (event: ToolPolicyFilterEvent) => void;
  },
  scheduledToolsAllow?: string[],
): AnyAgentTool[] {
  if (tools.length === 0) {
    return tools;
  }
  const permitted = applyEmbeddedAttemptToolsAllow(tools, params.toolsAllow, {
    toolMeta: (tool) => getPluginToolMeta(tool),
  });
  const allowed = scheduledToolsAllow
    ? applyEmbeddedAttemptToolsAllow(permitted, scheduledToolsAllow, {
        toolMeta: (tool) => getPluginToolMeta(tool),
      })
    : permitted;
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
    scheduledToolsAllow?: string[];
    projectedMcpServers?: CodexMcpServersConfig;
    retireSessionRuntimeAfterDispose?: boolean;
  },
): Promise<StaticHarnessMcpTools> {
  const conversationCapabilityProfile = await resolveHarnessCapabilityProfile(params);
  const reserved = new Set(params.reservedToolNames);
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
    reservedToolNames: reserved,
    ...(retireSnapshotRuntime ? { disposeRuntime: retireSnapshotRuntime } : {}),
  });
  try {
    const omissions: string[] = [];
    const omittedToolNames = new Set<string>();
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
    const policyTools = applyHarnessToolPolicy(
      liveRuntime.tools,
      policyParams,
      params.scheduledToolsAllow,
    );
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
      onOmitted: (message, toolName) => {
        omissions.push(message);
        if (toolName) {
          omittedToolNames.add(toolName.toLowerCase());
        }
      },
    });
    liveRuntime.restrictAppTools?.(
      applyConfiguredMcpApproval(
        applyHarnessToolPolicy(
          liveRuntime.appTools ?? liveRuntime.tools,
          policyParams,
          params.scheduledToolsAllow,
        ),
        {
          fullPermission,
          ...projectedApproval,
          ...(params.requestInteractiveCodexApproval
            ? {}
            : { onOmitted: (message: string) => omissions.push(message) }),
        },
      ),
    );
    const diagnostics = liveRuntime.diagnostics ?? [];
    const notice = (issues: typeof diagnostics, prioritizeOmissions = false) => {
      const failures = issues.map(
        (diagnostic) => `${diagnostic.serverName}: ${diagnostic.message}`,
      );
      const messages = prioritizeOmissions
        ? [...omissions, ...failures]
        : [...failures, ...omissions];
      const runLabel = params.requestInteractiveCodexApproval ? "this run" : "this scheduled run";
      const bounded = [...new Set(messages)]
        .map((message) => truncateUtf16Safe(message.replaceAll(/\s+/g, " ").trim(), 180))
        .filter(Boolean)
        .slice(0, 4);
      return bounded.length > 0
        ? `Configured MCP is incomplete for ${runLabel}: ${bounded.join("; ")}. ` +
            "Do not claim MCP-backed work succeeded; report this blocker to the operator."
        : undefined;
    };
    const diagnosticNotice = notice(diagnostics);
    const isRuntimeWideDiagnostic = (diagnostic: (typeof diagnostics)[number]) =>
      diagnostic.serverName === "Gateway" && diagnostic.launchSummary === "MCP runtime capacity";
    const catalog = acquisition.runtime.peekCatalog();
    const canonicalSafePrefixes = new Map<string, Set<string>>();
    const rawFallbackPrefixes = new Map<string, Set<string>>();
    const addPrefix = (map: Map<string, Set<string>>, serverName: string, value?: string) => {
      const normalized = value?.trim().toLowerCase();
      if (!normalized) {
        return;
      }
      const prefixes = map.get(serverName) ?? new Set<string>();
      prefixes.add(`${normalized}__`);
      map.set(serverName, prefixes);
    };
    const diagnosticServerNames = new Set<string>();
    const orderedServerNames: string[] = [];
    const seenServers = new Set<string>();
    const trackServer = (serverName: string) => {
      if (!seenServers.has(serverName)) {
        seenServers.add(serverName);
        orderedServerNames.push(serverName);
      }
    };
    for (const serverName of Object.keys(catalog?.servers ?? {})) {
      trackServer(serverName);
    }
    for (const diagnostic of diagnostics) {
      if (!isRuntimeWideDiagnostic(diagnostic)) {
        diagnosticServerNames.add(diagnostic.serverName);
        trackServer(diagnostic.serverName);
      }
    }
    const assignedSafeNames = assignSafeServerNames(orderedServerNames);
    for (const serverName of Object.keys(catalog?.servers ?? {})) {
      addPrefix(
        canonicalSafePrefixes,
        serverName,
        catalog?.servers[serverName]?.safeServerName ?? assignedSafeNames.get(serverName),
      );
      addPrefix(rawFallbackPrefixes, serverName, serverName);
    }
    for (const tool of catalog?.tools ?? []) {
      addPrefix(canonicalSafePrefixes, tool.serverName, tool.safeServerName);
      addPrefix(rawFallbackPrefixes, tool.serverName, tool.serverName);
    }
    for (const diagnostic of diagnostics) {
      if (isRuntimeWideDiagnostic(diagnostic)) {
        continue;
      }
      addPrefix(
        canonicalSafePrefixes,
        diagnostic.serverName,
        diagnostic.safeServerName ?? assignedSafeNames.get(diagnostic.serverName),
      );
      addPrefix(rawFallbackPrefixes, diagnostic.serverName, diagnostic.serverName);
    }
    const findUniquePrefixOwner = (
      lower: string,
      prefixMap: Map<string, Set<string>>,
    ): { serverName: string; matched: true } | { matched: false } | { ambiguous: true } => {
      const matches: Array<{ serverName: string; prefixLen: number }> = [];
      for (const [serverName, prefixes] of prefixMap) {
        let bestLen = 0;
        for (const prefix of prefixes) {
          if (lower.startsWith(prefix) && lower.length > prefix.length) {
            bestLen = Math.max(bestLen, prefix.length);
          }
        }
        if (bestLen > 0) {
          matches.push({ serverName, prefixLen: bestLen });
        }
      }
      if (matches.length === 0) {
        return { matched: false };
      }
      const maxLen = Math.max(...matches.map((match) => match.prefixLen));
      const longestOwners = matches.filter((match) => match.prefixLen === maxLen);
      const owner = longestOwners[0];
      if (!owner || longestOwners.length !== 1) {
        return { ambiguous: true };
      }
      return { serverName: owner.serverName, matched: true };
    };
    const buildDetails = (
      relevant: typeof diagnostics,
      prioritizeOmissions = false,
    ): ScheduledMcpNoticeDetails | undefined => {
      const text = notice(relevant, prioritizeOmissions);
      if (!text) {
        return undefined;
      }
      const failedSafeServers = new Set<string>();
      for (const diagnostic of relevant) {
        if (isRuntimeWideDiagnostic(diagnostic)) {
          continue;
        }
        for (const prefix of canonicalSafePrefixes.get(diagnostic.serverName) ?? []) {
          failedSafeServers.add(prefix.slice(0, -2));
        }
        const safe = diagnostic.safeServerName?.trim().toLowerCase();
        if (safe) {
          failedSafeServers.add(safe);
        }
        const raw = diagnostic.serverName.trim().toLowerCase();
        if (raw) {
          failedSafeServers.add(raw);
        }
      }
      return {
        notice: text,
        failedTools: [...omittedToolNames],
        failedSafeServers: [...failedSafeServers],
        runtimeWide: relevant.some(isRuntimeWideDiagnostic),
      };
    };
    const scheduledNoticeDetails: StaticHarnessMcpTools["scheduledNoticeDetails"] = (
      selection,
      entries,
    ) => {
      if (!isFiniteCronCreatorSelection(selection, entries)) {
        return buildDetails(diagnostics);
      }
      if (!hasVerifiedCronCreatorSelection(selection, entries)) {
        const dependsOnMcp = allowed.length > 0 || selection.some((name) => name.includes("__"));
        const attributedServers = new Set<string>();
        for (const name of selection) {
          const lower = name.toLowerCase();
          const canonical = findUniquePrefixOwner(lower, canonicalSafePrefixes);
          const resolved =
            "matched" in canonical && !canonical.matched
              ? findUniquePrefixOwner(lower, rawFallbackPrefixes)
              : canonical;
          if ("serverName" in resolved && diagnosticServerNames.has(resolved.serverName)) {
            attributedServers.add(resolved.serverName);
          }
        }
        const relevant = diagnostics.filter(
          (diagnostic) =>
            (dependsOnMcp && isRuntimeWideDiagnostic(diagnostic)) ||
            attributedServers.has(diagnostic.serverName),
        );
        return buildDetails(relevant, true);
      }
      const selected = new Set(allowed.map((tool) => getPluginToolMeta(tool)?.mcp?.serverName));
      return buildDetails(
        diagnostics.filter(
          (diagnostic) =>
            selected.has(diagnostic.serverName) ||
            (selected.size > 0 && isRuntimeWideDiagnostic(diagnostic)),
        ),
      );
    };
    const scheduledNotice: StaticHarnessMcpTools["scheduledNotice"] = (selection, entries) =>
      scheduledNoticeDetails(selection, entries)?.notice;
    return {
      tools: allowed,
      ...(interactiveToolNames.size ? { interactiveToolNames } : {}),
      ...(diagnosticNotice ? { diagnosticNotice } : {}),
      ...((diagnostics.length || omissions.length) && !params.requestInteractiveCodexApproval
        ? { scheduledNotice, scheduledNoticeDetails }
        : {}),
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
