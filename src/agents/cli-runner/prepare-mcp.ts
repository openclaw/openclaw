import type { McpLoopbackRequestContext } from "../../gateway/mcp-grant-store.js";
import { ensureMcpLoopbackServer } from "../../gateway/mcp-http.js";
import { getActiveMcpLoopbackRuntime } from "../../gateway/mcp-http.loopback-runtime.js";
import type { resolveMcpLoopbackScopedTools } from "../../gateway/mcp-http.runtime.js";
import { NODE_CLAUDE_SKILLS_CAPABILITY } from "../../infra/node-claude-skill-protocol.js";
import { getInProcessGatewayRequestContext } from "../../plugins/runtime/gateway-request-scope.js";
import {
  type ToolGrant,
  exactToolGrant,
  isExactToolGrant,
  toolGrantNames,
} from "../../shared/tool-grant.js";
import type { ResolvedCliBackend } from "../cli-backends.js";
import { prepareConversationCapabilityProfile } from "../conversation-capability-profile.js";
import { applyEmbeddedToolGrant } from "../embedded-agent-runner/run/attempt-tool-grant.js";
import { resolveExecConfigState } from "../exec-defaults.js";
import { resolveSandboxRuntimeStatusAsync } from "../sandbox/runtime-status.js";
import type { SandboxContext } from "../sandbox/types.js";
import { isCoreCodingSurfaceToolName, listCoreToolFactoryDescriptors } from "../tool-catalog.js";
import { toolPolicyNames } from "../tool-operation-identity.js";
import { hasRestrictiveAllowPolicy, normalizeToolPolicyName } from "../tool-policy.js";
import { finalizeCliMcpGrant } from "./mcp-grant-context.js";
import { projectNativeMcpRunContext } from "./native-mcp-context.js";
import { admitCliRunParams } from "./run-admission.js";
import type { RunCliAgentParams } from "./types.js";

type ResolveMcpTools = typeof resolveMcpLoopbackScopedTools;
type McpScope = Parameters<ResolveMcpTools>[0];

export async function resolveCliNativeMcpPolicy(
  run: RunCliAgentParams,
  options: {
    config: McpScope["cfg"];
    policySessionKey: string | undefined;
    policyAgentId: string;
    modelProvider: string;
    modelId: string;
    workspaceDir: string;
    cwd: string;
    runtimeToolsAllowPolicy?: ToolGrant;
  },
) {
  const requesterSessionKey = run.sessionKey ?? options.policySessionKey;
  const sandboxStatus = await resolveSandboxRuntimeStatusAsync({
    cfg: options.config,
    sessionKey: options.policySessionKey,
    agentId: options.policyAgentId,
    preparedSessionEntry:
      options.policySessionKey === run.sessionKey ? run.sessionEntry : undefined,
  });
  return prepareConversationCapabilityProfile({
    ...projectNativeMcpRunContext(run),
    config: options.config,
    sessionKey: options.policySessionKey,
    sandboxSessionKey: requesterSessionKey,
    preparedSessionEntry:
      run.sessionEntry && requesterSessionKey
        ? { sessionKey: requesterSessionKey, entry: run.sessionEntry }
        : undefined,
    runSessionKey:
      run.sessionKey && run.sessionKey !== options.policySessionKey ? run.sessionKey : undefined,
    agentId: options.policyAgentId,
    modelProvider: options.modelProvider,
    modelId: options.modelId,
    workspaceDir: options.workspaceDir,
    cwd: options.cwd,
    sandboxToolPolicy: sandboxStatus.sandboxed ? sandboxStatus.toolPolicy : undefined,
    runtimeToolAllowlist: toolGrantNames(options.runtimeToolsAllowPolicy),
    inheritRuntimeToolAllowlist: true,
  });
}

export async function prepareCliMcpToolProjection(
  params: RunCliAgentParams,
  options: {
    agentId: string;
    context: McpScope["context"];
    runtimeToolsAllowPolicy?: ToolGrant;
    defaultMediatedToolNames?: readonly string[];
    resources: DisposableStack;
    preparedSandbox?: SandboxContext;
    policySessionKey: string | undefined;
    policyAgentId: string;
    scope: Pick<
      McpScope,
      | "cfg"
      | "skillLibraryAuthoring"
      | "bundledTools"
      | "authProfileStore"
      | "authProfileStoreAgentDir"
      | "getCurrentUserMessages"
    >;
    forGrant: (sessionKey: string) => Promise<Pick<McpScope, "memoryAudience">>;
    resolvePolicyTools: ResolveMcpTools;
    resolveScopedTools: ResolveMcpTools;
  },
) {
  const grant =
    options.runtimeToolsAllowPolicy ??
    (params.cliToolAvailability && exactToolGrant(params.cliToolAvailability.openClaw.slice()));
  const context = grant
    ? { ...options.context, toolsAllow: toolGrantNames(grant) }
    : options.context;
  const resolveTools =
    grant && !isExactToolGrant(grant) ? options.resolvePolicyTools : options.resolveScopedTools;
  const admittedParams = await admitCliRunParams(params, options.agentId);
  const filesystemTools = listCoreToolFactoryDescriptors().filter(
    ({ name }) =>
      isCoreCodingSurfaceToolName(name) ||
      ["view_image", "pdf", "image_generate", "video_generate", "music_generate"].includes(name),
  );
  const needsSandbox =
    options.defaultMediatedToolNames?.some(isCoreCodingSurfaceToolName) ||
    grant === undefined ||
    applyEmbeddedToolGrant(filesystemTools, grant).length > 0;
  const sandboxStatus = needsSandbox
    ? await resolveSandboxRuntimeStatusAsync({
        cfg: options.scope.cfg,
        sessionKey: admittedParams.sessionKey,
        agentId: options.agentId,
        classificationSessionKey: options.policySessionKey,
        classificationAgentId: options.policyAgentId,
        preparedSessionEntry:
          options.policySessionKey === admittedParams.sessionKey &&
          options.policyAgentId === options.agentId
            ? admittedParams.sessionEntry
            : undefined,
      })
    : undefined;
  const preparedSandbox =
    options.preparedSandbox ??
    (sandboxStatus?.sandboxed
      ? (options.resources.use(
          await (
            await import("../workspace-sandbox.js")
          ).preparePluginHarnessWorkspace({
            config: options.scope.cfg,
            agentId: options.agentId,
            sessionId: admittedParams.sessionId,
            sessionKey: admittedParams.sessionKey,
            sandboxSessionKey: options.policySessionKey,
            sandboxAgentId: options.policyAgentId,
            execOverrides: admittedParams.execOverrides,
            permissionMode: admittedParams.sessionEntry?.permissionMode,
            skillsSnapshot: admittedParams.skillsSnapshot,
            workspaceDir: options.context.workspaceDir ?? admittedParams.workspaceDir,
            abortSignal: admittedParams.abortSignal,
            admittedRunContext: admittedParams.admittedRunContext,
          }),
        ).workspace.sandbox ?? undefined)
      : undefined);
  if (sandboxStatus?.sandboxed && !preparedSandbox?.enabled) {
    throw new Error(
      "The session sandbox could not be prepared. Choose a compatible runtime or repair the sandbox.",
    );
  }
  admittedParams.assertCurrent?.();
  const grantAudience = await options.forGrant(context.sessionKey);
  const { tools } = await resolveTools({
    ...options.scope,
    ...(grantAudience.memoryAudience ? { memoryAudience: grantAudience.memoryAudience } : {}),
    ...(admittedParams.messageActionTurnCapability
      ? { messageActionTurnCapability: admittedParams.messageActionTurnCapability }
      : {}),
    defaultMediatedToolNames: options.defaultMediatedToolNames,
    preparedSandbox,
    signal: admittedParams.abortSignal,
    context,
    admittedRunContext: admittedParams.admittedRunContext,
  });
  return { params: admittedParams, tools, grantAudience, preparedSandbox };
}

export function resolveCliMcpToolOwnership(
  run: RunCliAgentParams,
  options: {
    backend: ResolvedCliBackend;
    enabled: boolean;
    nodePlacement: boolean;
    skipPreparation: boolean;
  },
) {
  const nodeExec =
    options.enabled &&
    resolveExecConfigState({
      cfg: run.config,
      sessionEntry: run.sessionEntry,
      execOverrides: run.execOverrides,
      agentId: run.agentId,
      sessionKey: run.sessionKey,
    }).host === "node";
  const hostOwnedTools =
    options.enabled &&
    !nodeExec &&
    run.cliToolAvailability === undefined &&
    options.backend.nativeToolMode === "selectable" &&
    options.backend.toolAvailabilityEnforcement === "execution-args" &&
    options.backend.resolveExecutionArgs !== undefined
      ? options.backend.hostOwnedTools?.map(normalizeToolPolicyName)
      : undefined;
  return {
    hostOwnedTools,
    nodeExec,
    bridgeConfiguredMcp: nodeExec && options.backend.id === "claude-cli",
    nodeWorkshopEnabled:
      options.nodePlacement &&
      !options.skipPreparation &&
      run.disableTools !== true &&
      run.skillLibraryAuthoring !== undefined &&
      getInProcessGatewayRequestContext()
        ?.nodeRegistry.get(run.sessionEntry?.execNode?.trim() ?? "")
        ?.caps.includes(NODE_CLAUDE_SKILLS_CAPABILITY) !== false,
  };
}

export function prepareCliMcpGrant(
  run: RunCliAgentParams,
  options: {
    context: McpLoopbackRequestContext | undefined;
    tools: readonly { name: string }[];
    runtimeToolsAllowPolicy: ToolGrant | undefined;
    promptBuildRestrictsTools: boolean;
    hostOwnedTools?: readonly string[];
    nativeAuthorityAllowed: boolean;
    projectNativeToolAuthority: ResolvedCliBackend["projectNativeToolAuthority"];
  },
) {
  const exclusiveTools = run.cliToolAvailability !== undefined || options.promptBuildRestrictsTools;
  const toolsAllow =
    run.cliToolAvailability?.openClaw ??
    (exclusiveTools || options.hostOwnedTools !== undefined
      ? options.tools.flatMap(toolPolicyNames)
      : undefined);
  const nativeAuthorityAllowed = options.nativeAuthorityAllowed && run.disableTools !== true;
  const projectNativeToolAuthority = nativeAuthorityAllowed
    ? options.projectNativeToolAuthority
    : undefined;
  const mediatedReadAllowed = options.tools.some((tool) => toolPolicyNames(tool).includes("read"));
  const resolveAdmittedReadAllowed = (nativeCapabilities: readonly string[] | undefined) =>
    run.disableTools !== true &&
    ((nativeAuthorityAllowed &&
      (nativeCapabilities === undefined || nativeCapabilities.includes("read"))) ||
      mediatedReadAllowed);
  const selectedNativeCapabilities =
    run.cliToolAvailability === undefined
      ? undefined
      : (projectNativeToolAuthority?.(run.cliToolAvailability.native) ?? []);
  const admittedReadAllowed = resolveAdmittedReadAllowed(selectedNativeCapabilities);
  const toolsAllowCatalogOnly =
    toolsAllow !== undefined &&
    run.disableTools !== true &&
    !options.promptBuildRestrictsTools &&
    options.context?.toolExecutionAllow === undefined &&
    !options.context?.excludedToolNames?.length &&
    (options.runtimeToolsAllowPolicy === undefined
      ? run.cliToolAvailability === undefined || run.cliMcpStartup?.implicit === true
      : !isExactToolGrant(options.runtimeToolsAllowPolicy) &&
        options.runtimeToolsAllowPolicy.some((name) => normalizeToolPolicyName(name) === "*") &&
        !hasRestrictiveAllowPolicy({ allow: options.runtimeToolsAllowPolicy }));
  const grantContext = options.context && {
    ...options.context,
    admittedReadAllowed,
    toolsAllowCatalogOnly: toolsAllowCatalogOnly || undefined,
  };
  return {
    exclusiveTools,
    projectNativeToolAuthority,
    resolveAdmittedReadAllowed,
    mcpGrant: finalizeCliMcpGrant(
      grantContext,
      toolsAllow,
      Boolean(projectNativeToolAuthority),
      run,
    ),
  };
}

export async function startCliMcpLoopbackRuntime() {
  try {
    await ensureMcpLoopbackServer();
  } catch (error) {
    throw new Error(
      `Bundled MCP is enabled, but the OpenClaw MCP loopback server failed to start: ${String(error)}`,
      { cause: error },
    );
  }
  const runtime = getActiveMcpLoopbackRuntime();
  if (!runtime) {
    throw new Error(
      "Bundled MCP is enabled, but the OpenClaw MCP loopback server did not publish a runtime after startup.",
    );
  }
  return runtime;
}
