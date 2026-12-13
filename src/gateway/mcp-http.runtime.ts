import { normalizeLowercaseStringOrEmpty as normalizeConcreteToolName } from "@openclaw/normalization-core/string-coerce";
import {
  readAdmittedRunOperatorAuthority,
  type AdmittedRunContext,
} from "../agents/admitted-run-context.js";
import { resolveSessionAgentIds } from "../agents/agent-scope.js";
import {
  finalizeAgentToolAvailability,
  gateAgentToolExecution,
  isAgentToolExecutionAvailable,
  markAgentToolExecutionUnavailable,
} from "../agents/agent-tool-availability.js";
import { copyAgentToolMetadata } from "../agents/agent-tool-metadata.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { hasMixedCliInput } from "../agents/cli-runner/input-attribution.js";
import {
  loadPairedComputerUseAvailabilityForSurface,
  type PairedComputerUseAvailability,
} from "../agents/computer-use-node-capabilities.js";
import {
  applyEmbeddedAttemptToolsAllow,
  applyEmbeddedToolEntryCap,
} from "../agents/embedded-agent-runner/run/attempt-tool-construction-plan.js";
import type { InstalledSkill } from "../agents/installed-skill-catalog.js";
import type { MemoryScribeWork } from "../agents/knowledge-memory-scribe.js";
import { isMemoryScribeSelection } from "../agents/knowledge-scribe-scope.js";
import { loadNodeExecAvailability } from "../agents/node-exec-availability.js";
import type { OpenClawSharedToolsOptions } from "../agents/openclaw-tools.types.js";
import { pickSandboxToolPolicy } from "../agents/sandbox-tool-policy.js";
import type { SandboxContext } from "../agents/sandbox/types.js";
import { prepareSessionCapabilityRead } from "../agents/subagents/spawn/subagent-session-store.js";
import {
  isCoreCodingSurfaceToolName,
  listCoreToolFactoryDescriptors,
} from "../agents/tool-catalog.js";
import { readToolExecutionRefusal } from "../agents/tool-effect-receipt.js";
import { toolPolicyNames } from "../agents/tool-operation-identity.js";
import { filterToolEntries } from "../agents/tool-operation-policy.js";
import {
  normalizeToolPolicyName,
  readToolAllowlistIntersection,
  toolPolicyRestrictsTools,
} from "../agents/tool-policy.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { getInProcessGatewayToolContext } from "../agents/tools/in-process-gateway.js";
import { hasSessionControlAuthority } from "../agents/tools/sessions-operator-authority.js";
import type { SessionEventSourcePolicy } from "../auto-reply/reply/session-event-contract.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { MemoryAudience } from "../plugins/memory-provider-types.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import type { SkillLibraryAuthoringCapability } from "../skills/library/authoring.js";
import type { SkillSnapshot } from "../skills/types.js";
import type { McpLoopbackRequestContext } from "./mcp-grant-store.js";
import {
  buildMcpToolSchema,
  readMcpLoopbackToolName,
  type McpLoopbackTool,
  type McpToolSchemaEntry,
} from "./mcp-http.schema.js";
import { withReadySessionRows } from "./session-row-prepared-read.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import { assertCompletionGrantLineage } from "./tool-resolution-completion.js";
import { resolveGatewayScopedTools } from "./tool-resolution.js";

// MCP loopback runtime scopes gateway tools to the current session/channel context.
const NATIVE_TOOL_EXCLUDE = new Set(
  listCoreToolFactoryDescriptors()
    .map(({ name }) => name)
    .filter(isCoreCodingSurfaceToolName),
);

export type McpLoopbackScopedTools = {
  agentId: string | undefined;
  // Tool policy resolves the workspace root (grant value, else the agent's
  // configured workspace). Hook context must carry the same one the tools were
  // built with, or before-tool-call policy resolves state against a different root.
  workspaceDir: string | undefined;
  tools: McpLoopbackTool[];
  toolSchema: McpToolSchemaEntry[];
  sessionFacts: ReturnType<typeof captureMcpCatalogSessionFacts>;
  /** Built from no session-row or live node facts, so one grant row may keep it. */
  reusable: boolean;
};

type McpLoopbackScopeParams = {
  admittedRunContext?: AdmittedRunContext;
  sessionEventSourcePolicy?: SessionEventSourcePolicy;
  context: Omit<McpLoopbackRequestContext, "senderIsOwner"> & { senderIsOwner?: boolean };
  cfg: OpenClawConfig;
  authProfileStore?: AuthProfileStore;
  authProfileStoreAgentDir?: string;
  skillLibraryAuthoring?: SkillLibraryAuthoringCapability;
  /** Run-owned installed-skill catalog for `skills_read` and `skills_search`; a CLI run supplies it. */
  installedSkills?: readonly InstalledSkill[];
  skillsSnapshot?: SkillSnapshot;
  /** Run-owned configured MCP tools; only an exclusive CLI run supplies them. */
  bundledTools?: readonly AnyAgentTool[];
  /** Host-selected coding owners for pre-grant projection only. */
  defaultMediatedToolNames?: readonly string[];
  preparedSandbox?: SandboxContext;
  messageActionTurnCapability?: string;
  /** Memory audience of the authenticating run-bound grant; cached per grant token. */
  memoryAudience?: MemoryAudience;
  observeMemoryImport?: MemoryScribeWork["observe"];
  getCurrentUserMessages?: OpenClawSharedToolsOptions["getCurrentUserMessages"];
  /** Liveness of the authenticating client grant row these tools are built for. */
  isGrantCurrent?: () => boolean;
  onYield?: (message: string, acknowledgment?: string) => Promise<void> | void;
  nodeExecAvailability?: Awaited<ReturnType<typeof loadNodeExecAvailability>>;
  pairedComputerUseAvailability?: PairedComputerUseAvailability;
  signal?: AbortSignal;
};

type LoopbackToolsAllowMode = "exact" | "policy";

async function captureMcpLoopbackScope(params: McpLoopbackScopeParams) {
  const canPreparePortal =
    params.context.senderIsOwner === false &&
    Boolean(params.context.sessionKey.trim() && params.context.sessionId);
  const gateway = canPreparePortal ? getInProcessGatewayToolContext() : undefined;
  const projection = gateway ? getSessionRowProjection(gateway) : undefined;
  const prepared = await prepareSessionCapabilityRead(() => {
    params.signal?.throwIfAborted();
    assertCompletionGrantLineage(params);
    hasSessionControlAuthority(readAdmittedRunOperatorAuthority(params.admittedRunContext));
    if (params.isGrantCurrent?.() === false) {
      throw new Error("MCP tool grant is no longer current");
    }
    if (
      canPreparePortal &&
      (getInProcessGatewayToolContext() !== gateway ||
        getSessionRowProjection(gateway) !== projection)
    ) {
      throw new Error("MCP tool preparation belongs to a retired Gateway");
    }
  });
  return {
    ...params,
    // Keep the snapshot used for factory construction in the existing catalog key.
    // A pre-steer lookup may finish later, but cannot repopulate the mixed-input slot.
    context:
      params.context.recordedInputProvenance?.kind === "external_user" &&
      hasMixedCliInput(params.admittedRunContext?.operationalRunInstance)
        ? { ...params.context, recordedInputProvenance: undefined }
        : params.context,
    projection,
    assertCurrent: prepared.read,
    [Symbol.dispose]: prepared.release,
  };
}

type CapturedMcpLoopbackScope = Awaited<ReturnType<typeof captureMcpLoopbackScope>>;

function captureMcpCatalogSessionFacts(params: CapturedMcpLoopbackScope) {
  if (!params.projection) {
    return undefined;
  }
  const { sessionAgentId: agentId } = resolveSessionAgentIds({
    config: params.cfg,
    sessionKey: params.context.sessionKey,
    agentId: params.context.agentId,
  });
  const row = params.projection.capture({ agentId, key: params.context.sessionKey });
  return {
    projection: params.projection,
    generation: row?.generation,
    revision: row?.databaseFactsRevision,
  };
}

function isMcpCatalogSessionCurrent(
  catalog: Pick<McpLoopbackScopedTools, "sessionFacts">,
  params: CapturedMcpLoopbackScope,
) {
  const current = captureMcpCatalogSessionFacts(params);
  return (
    catalog.sessionFacts?.projection === current?.projection &&
    catalog.sessionFacts?.generation === current?.generation &&
    catalog.sessionFacts?.revision === current?.revision
  );
}

function resolveMediatedNativeTools(
  toolsAllow: string[] | undefined,
  mode: LoopbackToolsAllowMode,
): Set<string> {
  if (mode === "exact") {
    return new Set(
      (toolsAllow ?? [])
        .map(normalizeConcreteToolName)
        .filter((name) => NATIVE_TOOL_EXCLUDE.has(name)),
    );
  }
  if (toolsAllow === undefined) {
    return new Set();
  }
  return new Set(
    applyEmbeddedAttemptToolsAllow(
      Array.from(NATIVE_TOOL_EXCLUDE, (name) => ({ name })),
      toolsAllow,
    ).map((tool) => tool.name),
  );
}

async function resolveNodeExecScope(
  params: CapturedMcpLoopbackScope,
  mode: LoopbackToolsAllowMode,
): Promise<CapturedMcpLoopbackScope> {
  const shouldResolveExec =
    !params.context.trustedInternalHandoff &&
    !toolPolicyRestrictsTools(pickSandboxToolPolicy(params.context.conversationToolPolicy)) &&
    params.context.nodeExecAllowed === true &&
    !params.defaultMediatedToolNames?.length &&
    resolveMediatedNativeTools(params.context.toolsAllow, mode).size === 0;
  if (!shouldResolveExec) {
    return params;
  }
  const nodeExecAvailability = await loadNodeExecAvailability(params.signal);
  params.assertCurrent();
  return { ...params, nodeExecAvailability };
}

function isComputerAllowedByMcpScope(
  params: McpLoopbackScopeParams,
  mode: LoopbackToolsAllowMode,
): boolean {
  const { toolsAllow } = params.context;
  if (mode === "exact") {
    return (
      toolsAllow === undefined ||
      toolsAllow.some((name) => normalizeConcreteToolName(name) === "computer")
    );
  }
  return applyEmbeddedAttemptToolsAllow([{ name: "computer" }], toolsAllow).length === 1;
}

type ResolvedNodeScope = {
  params: CapturedMcpLoopbackScope;
  policyResolved?: McpLoopbackScopedTools;
};

async function resolvePairedComputerNodeScope(
  params: CapturedMcpLoopbackScope,
  mode: LoopbackToolsAllowMode,
): Promise<ResolvedNodeScope> {
  params.assertCurrent();
  const canReachOrdinaryComputerSurface =
    isComputerAllowedByMcpScope(params, mode) && params.context.modelHasVision !== false;
  if (!canReachOrdinaryComputerSurface) {
    return { params };
  }
  // Resolve the actual configured surface before contacting Gateway. Grant policy
  // alone is insufficient: profile, agent, sandbox, sender, and Gateway policy
  // can all remove computer from the final catalog.
  const policyResolved = await resolveMcpLoopbackTools(params, mode);
  params.assertCurrent();
  const computerAllowed = policyResolved.tools.some(
    (tool) => readMcpLoopbackToolName(tool) === "computer" && isAgentToolExecutionAvailable(tool),
  );
  const pairedComputerUseAvailability = await loadPairedComputerUseAvailabilityForSurface({
    computerAllowed,
    modelHasVision: params.context.modelHasVision,
    signal: params.signal,
  });
  params.assertCurrent();
  if (!pairedComputerUseAvailability) {
    return { params, policyResolved };
  }
  const resolvedParams = {
    params: {
      ...params,
      pairedComputerUseAvailability,
    },
  };
  // Rebuild computer with the prepared host/node action projection and target status.
  return pairedComputerUseAvailability.prepared
    ? resolvedParams
    : { ...resolvedParams, policyResolved };
}

async function resolveMcpLoopbackTools(
  params: CapturedMcpLoopbackScope,
  mode: LoopbackToolsAllowMode,
  policyResolved?: McpLoopbackScopedTools,
): Promise<McpLoopbackScopedTools> {
  return withReadyMcpSession(params, () =>
    policyResolved && isMcpCatalogSessionCurrent(policyResolved, params)
      ? policyResolved
      : constructMcpLoopbackTools(params, mode),
  );
}

async function withReadyMcpSession<T>(
  params: CapturedMcpLoopbackScope,
  consume: () => T,
): Promise<T> {
  params.assertCurrent();
  const { sessionKey, sessionId, senderIsOwner } = params.context;
  if (!params.projection || !sessionId || senderIsOwner !== false) {
    return consume();
  }
  const { sessionAgentId: agentId } = resolveSessionAgentIds({
    config: params.cfg,
    sessionKey,
    agentId: params.context.agentId,
  });
  let receipt: {
    sessionFacts: ReturnType<typeof captureMcpCatalogSessionFacts>;
    sharingRevision: object | undefined;
  };
  do {
    receipt = await withReadySessionRows(
      params.projection,
      () => [{ agentId, key: sessionKey }],
      () => {
        params.assertCurrent();
        return {
          sessionFacts: captureMcpCatalogSessionFacts(params),
          sharingRevision: params.projection?.sharingRevision,
        };
      },
    );
    params.assertCurrent();
  } while (
    receipt.sharingRevision === undefined ||
    receipt.sharingRevision !== params.projection.sharingRevision ||
    !isMcpCatalogSessionCurrent(receipt, params)
  );
  return consume();
}

async function constructMcpLoopbackTools(
  params: CapturedMcpLoopbackScope,
  mode: LoopbackToolsAllowMode,
): Promise<McpLoopbackScopedTools> {
  params.assertCurrent();
  // Retain the row identity so construction cannot publish facts from before an awaited read.
  const sessionFacts = captureMcpCatalogSessionFacts(params);
  const {
    toolsAllow,
    webSearchDisabled,
    excludedToolNames,
    toolSurfacePresentation: _presentation,
    ...context
  } = params.context;
  const excludeToolNames = new Set(NATIVE_TOOL_EXCLUDE);
  if (webSearchDisabled) {
    excludeToolNames.add("web_search");
  }
  // Restricted CLI grants use OpenClaw's implementations for coding tools;
  // native CLI tools bypass path, approval, sandbox, and exec policy.
  const mediatedNativeTools =
    toolsAllow === undefined &&
    (context.trustedInternalHandoff ||
      toolPolicyRestrictsTools(pickSandboxToolPolicy(context.conversationToolPolicy)))
      ? new Set(NATIVE_TOOL_EXCLUDE)
      : resolveMediatedNativeTools(toolsAllow, mode);
  for (const toolName of params.defaultMediatedToolNames ?? []) {
    const name = normalizeToolPolicyName(toolName);
    if (!NATIVE_TOOL_EXCLUDE.has(name)) {
      throw new Error(`Unknown host-owned coding tool: ${toolName}`);
    }
    mediatedNativeTools.add(name);
  }
  const includeNodeExecTool = context.nodeExecAllowed === true && mediatedNativeTools.size === 0;
  const scribe = context.toolBindings?.knowledge_scribe;
  const memoryImport = scribe === "memory" || isMemoryScribeSelection(scribe);
  if (memoryImport && toolsAllow === undefined) {
    mediatedNativeTools.add("read");
  }
  for (const toolName of mediatedNativeTools) {
    excludeToolNames.delete(toolName);
  }
  if (includeNodeExecTool) {
    excludeToolNames.delete("exec");
  }
  for (const toolName of excludedToolNames ?? []) {
    excludeToolNames.add(normalizeToolPolicyName(toolName));
  }
  const scopeOptions: Parameters<typeof resolveGatewayScopedTools>[0] = {
    ...context,
    messageActionTurnCapability: params.messageActionTurnCapability,
    memoryAudience: params.memoryAudience,
    getCurrentUserMessages: params.getCurrentUserMessages,
    ...(params.observeMemoryImport
      ? {
          toolBindings: {
            ...context.toolBindings,
            knowledge_memory_import_progress: params.observeMemoryImport,
          },
        }
      : {}),
    toolsAllow,
    disablePluginTools: toolsAllow?.length === 0 && !readToolAllowlistIntersection(toolsAllow),
    cfg: params.cfg,
    authProfileStore: params.authProfileStore,
    onYield: params.onYield,
    skillLibraryAuthoring: params.skillLibraryAuthoring,
    installedSkills: params.installedSkills,
    skillsSnapshot: params.skillsSnapshot,
    bundledTools: params.bundledTools,
    nativeCronCreatorToolAllowlist: context.nativeCronCreatorToolAllowlist ?? undefined,
    agentDir: params.authProfileStoreAgentDir,
    conversationReadOrigin: "delegated",
    surface: "loopback",
    admittedRunContext: params.admittedRunContext,
    sessionEventSourcePolicy: params.sessionEventSourcePolicy,
    isGrantCurrent: params.isGrantCurrent,
    excludeToolNames,
    mediatedToolNames: mediatedNativeTools,
    preparedSandbox: params.preparedSandbox,
    memoryImportRead: memoryImport && mediatedNativeTools.has("read"),
    includeNodeExecTool,
    nodeExecAvailable: params.nodeExecAvailability?.isAvailable,
    pairedNodeComputerUse: params.pairedComputerUseAvailability?.prepared,
  };
  const scoped = await resolveGatewayScopedTools(scopeOptions, params.assertCurrent);
  params.assertCurrent();
  const permissionTools = scoped.permissionTools ?? scoped.tools;
  const allowedTools = resolveAllowedLoopbackHandles(permissionTools, toolsAllow, mode);
  // A session's loopback lists one tool set; its grant refuses what it omits at call time.
  // A sessionless grant, or a grant that allows nothing, keeps removing tools.
  const tools =
    params.admittedRunContext && toolsAllow?.length
      ? permissionTools.map((tool) => {
          const allowed = allowedTools.get(tool);
          if (allowed) {
            return allowed;
          }
          // An unavailable tool can still run part of its work (a scoped read split), so only
          // an inert refusal keeps its own message; anything else outside the grant is refused.
          const refused =
            readToolExecutionRefusal(tool.execute)?.pureGate === true
              ? copyAgentToolMetadata(tool, { ...tool })
              : gateAgentToolExecution(
                  tool,
                  `${tool.name} is outside the tools this run's grant allows. Do not retry ${tool.name}.`,
                );
          return markAgentToolExecutionUnavailable(refused, true);
        })
      : [...allowedTools.values()];
  const toolSchema = buildMcpToolSchema(tools);
  // Descendants inherit only the granted operations of schema-visible tools.
  const schemaNames = new Set(toolSchema.map((tool) => tool.name));
  scoped.captureFinalToolAllowlists?.(
    new Set(
      [...allowedTools.values()]
        .filter((tool) => schemaNames.has(tool.name))
        .flatMap(toolPolicyNames),
    ),
  );
  const presentedNames = new Set(scoped.tools.map((tool) => tool.name));
  return {
    agentId: scoped.agentId,
    workspaceDir: scoped.workspaceDir,
    // The grant cap can remove a tool another tool's affordance depends on, such as
    // `skills_read` for body matches in `skills_search`; bind them to the final set.
    tools: finalizeAgentToolAvailability(tools.filter((tool) => presentedNames.has(tool.name))),
    toolSchema: toolSchema.filter((tool) => presentedNames.has(tool.name)),
    sessionFacts,
    reusable:
      !sessionFacts && !params.nodeExecAvailability && !params.pairedComputerUseAvailability,
  };
}

async function resolveMcpLoopbackCatalog(
  params: McpLoopbackScopeParams,
  mode: LoopbackToolsAllowMode,
): Promise<McpLoopbackScopedTools> {
  using scope = await captureMcpLoopbackScope(params);
  const resolved = await resolvePairedComputerNodeScope(
    await resolveNodeExecScope(scope, mode),
    mode,
  );
  for (;;) {
    const tools = await resolveMcpLoopbackTools(resolved.params, mode, resolved.policyResolved);
    resolved.params.assertCurrent();
    if (isMcpCatalogSessionCurrent(tools, resolved.params)) {
      return tools;
    }
  }
}

/** Resolves loopback-visible tools from the exact names carried by a minted grant. */
export function resolveMcpLoopbackScopedTools(
  params: McpLoopbackScopeParams,
): Promise<McpLoopbackScopedTools> {
  return resolveMcpLoopbackCatalog(params, "exact");
}

/** Materializes runtime policy expressions against the concrete loopback catalog. */
export function resolveMcpLoopbackPolicyTools(
  params: McpLoopbackScopeParams,
): Promise<McpLoopbackScopedTools> {
  return resolveMcpLoopbackCatalog(params, "policy");
}

/** Pair each listed handle with its narrowed executor, not just its presentation name. */
function resolveAllowedLoopbackHandles(
  tools: McpLoopbackTool[],
  toolsAllow: string[] | undefined,
  mode: LoopbackToolsAllowMode,
) {
  const entries = tools.map((tool) => [tool, tool] as const);
  if (!toolsAllow) {
    return new Map(entries);
  }
  type Entry = (typeof entries)[number];
  const toolOf = ([, tool]: Entry) => tool;
  const withTool = ([source]: Entry, tool: McpLoopbackTool): Entry => [source, tool];
  if (mode === "exact") {
    const allowed = new Set(toolsAllow.map(normalizeConcreteToolName).filter(Boolean));
    return new Map(
      filterToolEntries(entries, toolOf, withTool, (name) =>
        allowed.has(normalizeConcreteToolName(name)),
      ),
    );
  }
  // Only the pre-mint policy path expands groups, globs, plugin IDs and coding aliases.
  return new Map(
    applyEmbeddedToolEntryCap(
      entries.filter(([, tool]) => readMcpLoopbackToolName(tool)),
      toolsAllow,
      toolOf,
      withTool,
      { toolMeta: getPluginToolMeta },
    ),
  );
}
