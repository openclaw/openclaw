import { normalizeLowercaseStringOrEmpty as normalizeConcreteToolName } from "@openclaw/normalization-core/string-coerce";
import {
  readAdmittedRunOperatorAuthority,
  type AdmittedRunContext,
} from "../agents/admitted-run-context.js";
import { resolveSessionAgentIds } from "../agents/agent-scope.js";
import {
  gateAgentToolExecution,
  isAgentToolExecutionAvailable,
  markAgentToolExecutionUnavailable,
  isInertAgentToolGate,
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
import { toolPolicyNames } from "../agents/tool-operation-identity.js";
import { filterToolEntries } from "../agents/tool-operation-policy.js";
import {
  normalizeToolPolicyName,
  readToolAllowlistIntersection,
  toolPolicyRestrictsTools,
} from "../agents/tool-policy.js";
import { listsFixedToolSet } from "../agents/tool-search-config.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { getInProcessGatewayToolContext } from "../agents/tools/in-process-gateway.js";
import { hasSessionControlAuthority } from "../agents/tools/sessions-operator-authority.js";
import type { SessionEventSourcePolicy } from "../auto-reply/reply/session-event-contract.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { MemoryAudience } from "../plugins/memory-provider-types.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { createExactToolMatcher, exactToolGrant } from "../shared/tool-grant.js";
import type { SkillLibraryAuthoringCapability } from "../skills/library/authoring.js";
import type { SkillEnv } from "../skills/runtime/env-overrides.js";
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

const NATIVE_TOOL_EXCLUDE = new Set(
  listCoreToolFactoryDescriptors()
    .map(({ name }) => name)
    .filter(isCoreCodingSurfaceToolName),
);

export type McpLoopbackScopedTools = {
  agentId: string | undefined;
  workspaceDir: string | undefined;
  tools: McpLoopbackTool[];
  toolSchema: McpToolSchemaEntry[];
  sessionFacts: ReturnType<typeof captureMcpCatalogSessionFacts>;
  /** Fingerprint of the live paired-computer catalog these tools were built from. */
  pairedComputerUseAvailabilityKey?: string;
  reusable: boolean;
};

type McpLoopbackScopeParams = {
  admittedRunContext?: AdmittedRunContext;
  sessionEventSourcePolicy?: SessionEventSourcePolicy;
  sessionEventSteerEligible?: true;
  sessionEventSteerNarrowed?: true;
  context: Omit<McpLoopbackRequestContext, "senderIsOwner"> & { senderIsOwner?: boolean };
  cfg: OpenClawConfig;
  authProfileStore?: AuthProfileStore;
  authProfileStoreAgentDir?: string;
  skillLibraryAuthoring?: SkillLibraryAuthoringCapability;
  skillsSnapshot?: SkillSnapshot;
  skillEnv?: SkillEnv;
  bundledTools?: readonly AnyAgentTool[];
  defaultMediatedToolNames?: readonly string[];
  preparedSandbox?: SandboxContext;
  messageActionTurnCapability?: string;
  memoryAudience?: MemoryAudience;
  observeMemoryImport?: MemoryScribeWork["observe"];
  getCurrentUserMessages?: OpenClawSharedToolsOptions["getCurrentUserMessages"];
  isGrantCurrent?: () => boolean;
  onYield?: (message: string, acknowledgment?: string) => Promise<void> | void;
  nodeExecAvailability?: Awaited<ReturnType<typeof loadNodeExecAvailability>>;
  pairedComputerUseAvailability?: PairedComputerUseAvailability;
  /** Frozen grant tool set to reuse if the live paired-computer catalog still matches. */
  reuseTools?: McpLoopbackScopedTools;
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
  const reuseTools = params.reuseTools;
  if (reuseTools?.pairedComputerUseAvailabilityKey !== undefined) {
    const availability = await loadPairedComputerUseAvailabilityForSurface({
      computerAllowed: true,
      modelHasVision: params.context.modelHasVision,
      signal: params.signal,
    });
    params.assertCurrent();
    if (availability?.cacheKey === reuseTools.pairedComputerUseAvailabilityKey) {
      return {
        params: { ...params, pairedComputerUseAvailability: availability },
        ...(reuseTools.reusable ? { policyResolved: reuseTools } : {}),
      };
    }
  }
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
    disablePluginTools:
      toolsAllow?.length === 0 &&
      (readToolAllowlistIntersection(toolsAllow) ?? [toolsAllow]).some((cap) => cap.length === 0),
    cfg: params.cfg,
    authProfileStore: params.authProfileStore,
    onYield: params.onYield,
    skillLibraryAuthoring: params.skillLibraryAuthoring,
    skillsSnapshot: params.skillsSnapshot,
    skillEnv: params.skillEnv,
    bundledTools: params.bundledTools,
    nativeCronCreatorToolAllowlist: context.nativeCronCreatorToolAllowlist ?? undefined,
    agentDir: params.authProfileStoreAgentDir,
    conversationReadOrigin: "delegated",
    surface: "loopback",
    admittedRunContext: params.admittedRunContext,
    sessionEventSourcePolicy: params.sessionEventSourcePolicy,
    sessionEventSteerEligible: params.sessionEventSteerEligible,
    sessionEventSteerNarrowed: params.sessionEventSteerNarrowed,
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
  const tools =
    params.admittedRunContext && toolsAllow?.length && listsFixedToolSet(context.sessionKey)
      ? permissionTools.map((tool) => {
          const allowed = allowedTools.get(tool);
          if (allowed) {
            return allowed;
          }
          const refused = isInertAgentToolGate(tool)
            ? copyAgentToolMetadata(tool, { ...tool })
            : gateAgentToolExecution(
                tool,
                `${tool.name} is outside the tools this run's grant allows. Do not retry ${tool.name}.`,
              );
          return markAgentToolExecutionUnavailable(refused, true);
        })
      : [...allowedTools.values()];
  const toolSchema = buildMcpToolSchema(tools);
  const schemaNames = new Set(toolSchema.map((tool) => tool.name));
  scoped.captureFinalToolAllowlists?.(
    new Set(
      [...allowedTools.values()]
        .filter((tool) => schemaNames.has(tool.name))
        .flatMap(toolPolicyNames),
    ),
  );
  const presentedNames = new Set(scoped.tools.map((tool) => tool.name));
  const resolvedTools = tools.filter((tool) => presentedNames.has(tool.name));
  // Live-fact catalogs (node exec availability or portal session facts) rebuild
  // each call, but the paired computer tool owns screenshot frames and
  // observationIds. Carry that instance across rebuilds while the paired-node
  // catalog fingerprint is unchanged.
  const preservedComputerTool =
    params.reuseTools?.pairedComputerUseAvailabilityKey !== undefined &&
    params.reuseTools.pairedComputerUseAvailabilityKey ===
      params.pairedComputerUseAvailability?.cacheKey
      ? params.reuseTools.tools.find(
          (tool) =>
            readMcpLoopbackToolName(tool) === "computer" && isAgentToolExecutionAvailable(tool),
        )
      : undefined;
  const toolsWithPreservedComputer =
    preservedComputerTool === undefined
      ? resolvedTools
      : resolvedTools.map((tool) =>
          readMcpLoopbackToolName(tool) === "computer" &&
          isAgentToolExecutionAvailable(tool) &&
          tool !== preservedComputerTool
            ? preservedComputerTool
            : tool,
        );
  return {
    agentId: scoped.agentId,
    workspaceDir: scoped.workspaceDir,
    tools: toolsWithPreservedComputer,
    toolSchema: toolSchema.filter((tool) => presentedNames.has(tool.name)),
    sessionFacts,
    ...(params.pairedComputerUseAvailability
      ? { pairedComputerUseAvailabilityKey: params.pairedComputerUseAvailability.cacheKey }
      : {}),
    // Computer tool state (screenshot frames, window observations) lives on the
    // tool instance. A grant may keep that set while the paired-computer catalog
    // fingerprint in pairedComputerUseAvailabilityKey stays current.
    reusable: !sessionFacts && !params.nodeExecAvailability,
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

export function resolveMcpLoopbackScopedTools(
  params: McpLoopbackScopeParams,
): Promise<McpLoopbackScopedTools> {
  return resolveMcpLoopbackCatalog(params, "exact");
}

export function resolveMcpLoopbackPolicyTools(
  params: McpLoopbackScopeParams,
): Promise<McpLoopbackScopedTools> {
  return resolveMcpLoopbackCatalog(params, "policy");
}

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
    return new Map(
      filterToolEntries(
        entries,
        toolOf,
        withTool,
        createExactToolMatcher(exactToolGrant(toolsAllow)),
      ),
    );
  }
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
