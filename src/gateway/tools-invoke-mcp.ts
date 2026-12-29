import { randomUUID } from "node:crypto";
import { TOOL_NAME_SEPARATOR } from "../agents/agent-bundle-mcp-names.js";
import { runWithSessionMcpRequestSignal } from "../agents/agent-bundle-mcp-request-context.js";
import { loadSessionMcpConfig } from "../agents/agent-bundle-mcp-runtime-config.js";
import { resolveAgentDir } from "../agents/agent-scope-config.js";
import { normalizeToolPolicyName } from "../agents/tool-policy.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { getRuntimeConfig } from "../config/io.js";
import type { SessionToolOverrides } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { logWarn } from "../logger.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { sessionMutationForbiddenError } from "./session-mutation-authorization-error.js";
import { prepareSessionMutationFacts } from "./session-sharing-preparation.js";

type SessionMcpOverrides = Pick<SessionToolOverrides, "mcpServers" | "mcpToolsDeny">;

const fingerprintMcpOverrides = (overrides: SessionMcpOverrides | undefined) =>
  JSON.stringify([overrides?.mcpServers ?? null, overrides?.mcpToolsDeny ?? null]);

async function prepareSessionMcpOverridesCheck(params: AcquireInvocationMcpToolsParams) {
  const facts = await prepareSessionMutationFacts({
    cfg: params.cfg,
    sessionKey: params.session.key,
    agentId: params.agentId,
    allowMissing: true,
  });
  const expected = fingerprintMcpOverrides(params.session.entry?.toolOverrides);
  const assertCurrent = () => {
    const current = facts.readCurrent(getRuntimeConfig()).target?.entry?.toolOverrides;
    if (fingerprintMcpOverrides(current) !== expected) {
      throw sessionMutationForbiddenError("Session MCP policy changed; retry the request");
    }
  };
  return { assertCurrent, release: facts.release };
}

type InvocationMcpTools = {
  tools: readonly AnyAgentTool[];
  unavailable?: string;
  restrictAppTools?: (tools: readonly AnyAgentTool[]) => void;
};

type AcquireInvocationMcpToolsParams = {
  toolName: string;
  listReservedToolNames: () => Promise<readonly string[]>;
  cfg: OpenClawConfig;
  workspaceDir: string;
  agentId: string;
  session: { key: string; entry: { toolOverrides?: SessionMcpOverrides } | undefined };
  owner: { disposals: Array<() => Promise<void>>; sessionChecks: Array<() => void> };
  signal: AbortSignal;
};

function resolveOtherServerDenials(params: AcquireInvocationMcpToolsParams): string[] | undefined {
  const requested = normalizeToolPolicyName(params.toolName);
  const { loaded, safeServerNamesByServer } = loadSessionMcpConfig({
    workspaceDir: params.workspaceDir,
    cfg: params.cfg,
    toolOverrides: params.session.entry?.toolOverrides,
    logDiagnostics: false,
  });
  let owned = false;
  const denials: string[] = [];
  for (const serverName of Object.keys(loaded.mcpServers)) {
    const safeName = safeServerNamesByServer.get(serverName) ?? serverName;
    const prefix = `${normalizeToolPolicyName(safeName)}${TOOL_NAME_SEPARATOR}`;
    if (requested.length > prefix.length && requested.startsWith(prefix)) {
      owned = true;
    } else {
      denials.push(`${safeName}${TOOL_NAME_SEPARATOR}*`);
    }
  }
  return owned ? denials : undefined;
}

async function acquireInvocationMcpTools(
  params: AcquireInvocationMcpToolsParams,
): Promise<InvocationMcpTools | undefined> {
  if (!params.toolName.includes(TOOL_NAME_SEPARATOR)) {
    return undefined;
  }
  const otherServerDenials = resolveOtherServerDenials(params);
  if (!otherServerDenials) {
    return undefined;
  }
  const { signal } = params;
  signal.throwIfAborted();
  const reservedToolNames = await params.listReservedToolNames();
  signal.throwIfAborted();
  const sessionPolicy = await prepareSessionMcpOverridesCheck(params);
  const mcp = await import("../agents/agent-bundle-mcp-tools.js");
  const sessionId = `tools-invoke:${randomUUID()}`;
  const retire = async () => {
    await mcp.retireSessionMcpRuntime({
      sessionId,
      reason: "tools-invoke-complete",
      onError: (error) =>
        logWarn(`tools-invoke: failed to retire MCP runtime ${sessionId}: ${String(error)}`),
    });
  };
  let abortRetirement: Promise<void> | undefined;
  const onAbort = () => {
    abortRetirement ??= retire();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    signal.throwIfAborted();
    const materialized = await runWithSessionMcpRequestSignal(signal, async () => {
      const lease = await mcp.acquireSessionMcpRuntime({
        sessionId,
        agentId: params.agentId,
        workspaceDir: params.workspaceDir,
        agentDir: resolveAgentDir(params.cfg, params.agentId),
        cfg: params.cfg,
        toolOverrides: params.session.entry?.toolOverrides,
        toolDenylist: otherServerDenials,
      });
      return await mcp.materializeBundleMcpToolsForRun({
        ...lease,
        agentId: params.agentId,
        reservedToolNames,
      });
    });
    const dispose = async () => {
      sessionPolicy.release();
      await retire();
      await materialized.dispose().catch((error: unknown) => {
        logWarn(`tools-invoke: failed to release MCP tools ${sessionId}: ${String(error)}`);
      });
    };
    if (signal.aborted) {
      await dispose();
      signal.throwIfAborted();
    }
    params.owner.disposals.push(dispose);
    params.owner.sessionChecks.push(sessionPolicy.assertCurrent);
    return {
      tools: materialized.tools,
      unavailable: materialized.diagnostics
        ?.map(({ serverName, message }) => `MCP server "${serverName}" is unavailable: ${message}`)
        .join("; "),
      restrictAppTools: materialized.restrictAppTools,
    };
  } catch (error) {
    sessionPolicy.release();
    await (abortRetirement ?? retire());
    signal.throwIfAborted();
    logWarn(`tools-invoke: MCP runtime unavailable for ${params.toolName}: ${String(error)}`);
    return { tools: [], unavailable: "MCP server unavailable" };
  } finally {
    signal.removeEventListener("abort", onAbort);
    await abortRetirement;
  }
}

type ResolveInvocationTools<T extends { tools: AnyAgentTool[] }> = (
  disablePluginTools: boolean,
  overrides?: { bundledTools?: readonly AnyAgentTool[] },
) => Promise<T>;

export async function resolveToolsWithInvocationMcp<T extends { tools: AnyAgentTool[] }>(params: {
  toolName: string;
  knownCoreTool: boolean;
  resolveTools: ResolveInvocationTools<T>;
  mcp: Omit<AcquireInvocationMcpToolsParams, "toolName" | "listReservedToolNames">;
}): Promise<{ resolved: T; mcpUnavailable?: string }> {
  const holdsName = ({ tools }: T) => tools.some(({ name }) => name === params.toolName);
  let resolved = await params.resolveTools(params.knownCoreTool);
  if (params.knownCoreTool && !holdsName(resolved)) {
    resolved = await params.resolveTools(false);
  }
  if (holdsName(resolved)) {
    return { resolved };
  }
  const mcpTools = await acquireInvocationMcpTools({
    ...params.mcp,
    toolName: params.toolName,
    listReservedToolNames: async () => resolved.tools.map(({ name }) => name),
  });
  if (!mcpTools) {
    return { resolved };
  }
  resolved = await params.resolveTools(false, { bundledTools: mcpTools.tools });
  mcpTools.restrictAppTools?.(resolved.tools.filter((tool) => getPluginToolMeta(tool)?.mcp));
  return { resolved, mcpUnavailable: mcpTools.unavailable };
}
