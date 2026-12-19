import { type ToolGrant, isExactToolGrant } from "../../shared/tool-grant.js";
import type { ResolvedCliBackend } from "../cli-backends.js";
import { hashCliSessionText } from "../cli-session.js";
import {
  prepareConversationCapabilityProfile,
  type ResolvedConversationCapabilityProfile,
} from "../conversation-capability-profile.js";
import { isConversationToolAllowed } from "../conversation-tool-policy-pipeline.js";
import { applyEmbeddedAttemptToolsAllow } from "../embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { resolveExecConfigState } from "../exec-defaults.js";
import { resolveSandboxRuntimeStatusAsync } from "../sandbox/runtime-status.js";
import { resolveEffectiveToolFsWorkspaceOnly } from "../tool-fs-policy.js";
import { copyToolGrant } from "../tool-policy-shared.js";
import { expandToolGroups } from "../tool-policy.js";
import { resolveToolSearchConfig } from "../tool-search-config.js";
import { getGatewayToolCallerIdentity } from "../tools/gateway-caller-context.js";
import { resolveCliNativeWebSearchEnabled } from "./bundle-mcp.js";
import { isClaudeServerSideTool } from "./prepare-claude.js";
import { resolveCliRuntimeToolsAllow } from "./tool-policy.js";
import type { RunCliAgentParams } from "./types.js";

export async function resolveCliRuntimeToolPolicy(input: {
  params: RunCliAgentParams;
  policySessionKey: string | undefined;
  policyAgentId: string;
  backendId: string;
  bundleMcp: boolean;
  canEnforceExactToolAvailability: boolean;
  projectNativeToolAuthority?: ResolvedCliBackend["projectNativeToolAuthority"];
  resolveManagedNativeTools?: ResolvedCliBackend["resolveManagedNativeTools"];
  sideQuestionToolMode?: ResolvedCliBackend["sideQuestionToolMode"];
  isSideQuestion: boolean;
  skipsTurnPreparation: boolean;
}): Promise<{
  params: RunCliAgentParams;
  runtimeToolsAllowPolicy: ToolGrant | undefined;
  managedNativeTools: readonly string[];
  nativeExecutionTools: readonly string[] | undefined;
}> {
  let { params } = input;
  const isNativeSearch = params.controlOperation === "web-search";
  const suppliedAvailability = params.cliToolAvailability;
  let runtimeToolsAllowPolicy: ToolGrant | undefined;
  let managedNativeTools: string[] = [];
  if (params.toolsAllow !== undefined) {
    if (params.cliToolAvailability !== undefined) {
      throw new Error(`CLI backend ${input.backendId} received conflicting runtime tool policies`);
    }
    if (resolveCliRuntimeToolsAllow(params.toolsAllow) === undefined) {
      params = { ...params, toolsAllow: undefined };
    } else {
      runtimeToolsAllowPolicy = copyToolGrant(params.toolsAllow);
      const cap = params.toolsAllow;
      const exact = isExactToolGrant(cap);
      const fallbackOpenClawTools = exact ? [...cap.allow] : expandToolGroups(cap);
      if (
        !exact &&
        fallbackOpenClawTools.includes("write") &&
        !fallbackOpenClawTools.includes("apply_patch")
      ) {
        fallbackOpenClawTools.push("apply_patch");
      }
      params = {
        ...params,
        toolsAllow: undefined,
        cliToolAvailability: {
          native: [],
          openClaw: fallbackOpenClawTools,
        },
      };
    }
  }
  if (
    params.disableTools === true &&
    !input.isSideQuestion &&
    input.canEnforceExactToolAvailability
  ) {
    runtimeToolsAllowPolicy = undefined;
    params = {
      ...params,
      toolsAllow: undefined,
      cliToolAvailability: { native: [], openClaw: [] },
    };
  }
  const requesterSessionKey = params.sessionKey ?? input.policySessionKey;
  const requesterProfile =
    params.disableTools === true || params.trustedInternalHandoff
      ? undefined
      : await prepareConversationCapabilityProfile({
          ...params,
          agentId: input.policyAgentId,
          sessionKey: input.policySessionKey,
          sandboxSessionKey: requesterSessionKey,
          preparedSessionEntry:
            params.sessionEntry && requesterSessionKey
              ? { sessionKey: requesterSessionKey, entry: params.sessionEntry }
              : undefined,
          modelProvider: params.modelProvider ?? params.provider,
          modelId: params.model,
        });
  const requesterPolicy = requesterProfile?.policy;
  const senderRestricted = requesterPolicy?.inheritedToolPolicySource === "sender";
  const delegatedExecution = Boolean(requesterPolicy?.delegatedToolPolicy);
  const workspaceOnly =
    (isNativeSearch || params.controlOperation === undefined || !input.skipsTurnPreparation) &&
    !(input.isSideQuestion && input.sideQuestionToolMode === "disabled") &&
    resolveEffectiveToolFsWorkspaceOnly({ cfg: params.config, agentId: input.policyAgentId });
  const exec = resolveExecConfigState({
    cfg: params.config,
    sessionEntry: params.sessionEntry,
    execOverrides: params.execOverrides,
    agentId: input.policyAgentId,
    sessionKey: input.policySessionKey,
  });
  const canMediateExecution =
    input.bundleMcp &&
    input.canEnforceExactToolAvailability &&
    !input.skipsTurnPreparation &&
    params.sessionEntry?.execHost !== "node";
  const sandbox =
    canMediateExecution || isNativeSearch
      ? await resolveSandboxRuntimeStatusAsync({
          cfg: params.config,
          sessionKey: params.sessionKey,
          agentId: params.agentId,
          classificationSessionKey: input.policySessionKey,
          classificationAgentId: input.policyAgentId,
          preparedSessionEntry:
            input.policySessionKey === params.sessionKey && input.policyAgentId === params.agentId
              ? params.sessionEntry
              : undefined,
        })
      : undefined;
  const mediatedExecution =
    canMediateExecution &&
    (sandbox?.sandboxed ||
      exec.host === "sandbox" ||
      exec.host === "node" ||
      (params.sessionEntry?.permissionMode !== undefined &&
        params.sessionEntry.permissionMode !== "full"));
  const ordinaryClaudeMediation =
    input.backendId === "claude-cli" &&
    input.bundleMcp &&
    input.canEnforceExactToolAvailability &&
    !input.isSideQuestion &&
    !input.skipsTurnPreparation &&
    params.sessionEntry?.execHost !== "node" &&
    params.cliToolAvailability === undefined &&
    exec.host !== "node";
  const canKeepSandboxServerTools =
    !input.isSideQuestion &&
    sandbox?.sandboxed &&
    !sandbox.sandboxRequired &&
    exec.host !== "sandbox" &&
    exec.host !== "node" &&
    (params.sessionEntry?.permissionMode === undefined ||
      params.sessionEntry.permissionMode === "full");
  if (isNativeSearch) {
    const caller = getGatewayToolCallerIdentity();
    const pinnedProvider = params.config?.tools?.web?.search?.provider?.trim().toLowerCase();
    const enabled =
      resolveCliNativeWebSearchEnabled(params, { bundleMcp: input.bundleMcp }) ||
      (pinnedProvider === input.backendId &&
        params.config?.tools?.web?.search?.enabled !== false &&
        params.toolOverrides?.webSearch !== false);
    if (
      !input.canEnforceExactToolAvailability ||
      !enabled ||
      params.sessionEntry?.toolOverrides?.webSearch === false ||
      caller?.sessionEventSettings?.toolOverrides?.webSearch === false ||
      !requesterProfile ||
      !isConversationToolAllowed(requesterProfile, "web_search")
    ) {
      throw new Error("Native web search is not enabled by this conversation's tool policy.");
    }
    if (
      params.disableTools ||
      params.trustedInternalHandoff ||
      params.toolExecutionAllow ||
      suppliedAvailability !== undefined ||
      runtimeToolsAllowPolicy !== undefined ||
      senderRestricted ||
      delegatedExecution ||
      caller?.readOnly ||
      resolveCliRuntimeToolsAllow(copyToolGrant(caller?.sessionEventToolsAllow)) !== undefined ||
      (caller?.sessionEventSettings?.permissionMode !== undefined &&
        caller.sessionEventSettings.permissionMode !== "full") ||
      (params.sessionEntry?.permissionMode !== undefined &&
        params.sessionEntry.permissionMode !== "full") ||
      exec.host === "node" ||
      caller?.workerTurnClaim
    ) {
      throw new Error("Native web search cannot use this run's mediated permissions or placement.");
    }
    const native = (
      input.resolveManagedNativeTools?.({
        config: params.config,
        agentId: input.policyAgentId,
      }) ?? []
    ).filter((name) => {
      const authority = input.projectNativeToolAuthority?.([name]);
      return authority?.length === 1 && authority[0] === "web_search";
    });
    if (native.length !== 1) {
      throw new Error(`CLI backend ${input.backendId} has no unambiguous native web search.`);
    }
    return {
      params: { ...params, cliToolAvailability: { native, openClaw: [], discovery: [] } },
      runtimeToolsAllowPolicy: undefined,
      managedNativeTools: [],
      nativeExecutionTools: workspaceOnly || canKeepSandboxServerTools ? [] : native,
    };
  }
  if (
    (params.trustedInternalHandoff ||
      senderRestricted ||
      delegatedExecution ||
      workspaceOnly ||
      mediatedExecution ||
      ordinaryClaudeMediation) &&
    params.disableTools !== true
  ) {
    if (
      !input.canEnforceExactToolAvailability ||
      !input.bundleMcp ||
      input.skipsTurnPreparation ||
      params.sessionEntry?.execHost === "node" ||
      params.trustedInternalHandoff?.settleBatch !== undefined
    ) {
      throw new Error(
        `CLI backend ${input.backendId} cannot enforce ${senderRestricted ? "conversation" : delegatedExecution ? "delegated execution" : params.trustedInternalHandoff ? "completion" : "workspace-only"} tool policy`,
      );
    }
    if (params.cliMcpStartup) {
      return {
        params,
        runtimeToolsAllowPolicy: undefined,
        managedNativeTools,
        nativeExecutionTools: params.cliToolAvailability?.native,
      };
    }
    managedNativeTools =
      params.cliToolAvailability === undefined &&
      !senderRestricted &&
      !delegatedExecution &&
      (!mediatedExecution || canKeepSandboxServerTools)
        ? (
            input.resolveManagedNativeTools?.({
              config: params.config,
              agentId: input.policyAgentId,
            }) ?? []
          ).filter(
            (name) =>
              (!workspaceOnly && !mediatedExecution) ||
              isClaudeServerSideTool(input.backendId, name),
          )
        : [];
    const exactWorkspaceTools =
      (workspaceOnly || mediatedExecution) &&
      params.cliToolAvailability &&
      runtimeToolsAllowPolicy === undefined
        ? [
            ...params.cliToolAvailability.openClaw,
            ...(input.projectNativeToolAuthority?.(params.cliToolAvailability.native) ?? []),
          ]
        : undefined;
    if (exactWorkspaceTools === undefined) {
      runtimeToolsAllowPolicy ??= senderRestricted
        ? (params.cliToolAvailability?.openClaw ?? ["*"])
        : ["*"];
    }
    params = {
      ...params,
      toolsAllow: undefined,
      cliToolAvailability: { native: managedNativeTools, openClaw: exactWorkspaceTools ?? [] },
    };
  }
  return {
    params,
    runtimeToolsAllowPolicy,
    managedNativeTools,
    nativeExecutionTools:
      workspaceOnly || canKeepSandboxServerTools
        ? params.cliToolAvailability?.native.filter((name) => !managedNativeTools.includes(name))
        : params.cliToolAvailability?.native,
  };
}

export function resolveCliBootstrapFileAccess(input: {
  backend: Pick<ResolvedCliBackend, "id" | "nativeToolMode">;
  params: Pick<RunCliAgentParams, "cliToolAvailability" | "disableTools">;
  managedNativeTools: readonly string[];
  projectedToolNames: readonly string[];
}): boolean {
  const { backend, params, managedNativeTools, projectedToolNames } = input;
  const selectedNativeToolsProvideFileAccess =
    params.cliToolAvailability === undefined ||
    params.cliToolAvailability.native.some((name) => !managedNativeTools.includes(name));
  const mediatedBootstrapFileAccess =
    backend.id === "claude-cli" &&
    projectedToolNames.includes("read") &&
    projectedToolNames.some((name) => ["write", "apply_patch"].includes(name));
  return (
    (((backend.nativeToolMode === "always-on" || backend.nativeToolMode === "selectable") &&
      selectedNativeToolsProvideFileAccess) ||
      mediatedBootstrapFileAccess) &&
    params.disableTools !== true
  );
}

export function capCliToolAvailability(
  params: RunCliAgentParams,
  toolsAllow: string[] | undefined,
  projectNativeToolAuthority?: ResolvedCliBackend["projectNativeToolAuthority"],
): RunCliAgentParams {
  const availability = params.cliToolAvailability;
  if (!availability || toolsAllow === undefined) {
    return params;
  }
  const cap = (names: string[], aliases?: (tool: { name: string }) => readonly string[]) =>
    applyEmbeddedAttemptToolsAllow(
      names.map((name) => ({ name })),
      toolsAllow,
      { toolAliases: aliases },
    ).map((tool) => tool.name);
  return {
    ...params,
    cliToolAvailability: {
      ...availability,
      native: cap(
        availability.native,
        projectNativeToolAuthority && ((tool) => projectNativeToolAuthority([tool.name])),
      ),
      openClaw: cap(availability.openClaw),
    },
  };
}

export async function retainPolicyAllowedManagedNativeTools(
  params: RunCliAgentParams,
  managedNativeTools: readonly string[],
  backend: Pick<ResolvedCliBackend, "bundleMcp" | "bundleMcpMode" | "projectNativeToolAuthority">,
  resolveCapabilityProfile: () => Promise<ResolvedConversationCapabilityProfile>,
): Promise<RunCliAgentParams> {
  const conferred = managedNativeTools.map(
    (name) => [name, backend.projectNativeToolAuthority?.([name]) ?? []] as const,
  );
  const availability = params.cliToolAvailability;
  if (!availability || conferred.every(([, capabilities]) => capabilities.length === 0)) {
    return params;
  }
  const nativeWebSearchEnabled = resolveCliNativeWebSearchEnabled(params, backend);
  const resolved = await resolveCapabilityProfile();
  const { policy } = resolved;
  const profile =
    policy.requesterPolicySource === "completion-handoff"
      ? {
          ...resolved,
          policy: { ...policy, inheritedToolPolicy: policy.sessionInheritedToolPolicy },
        }
      : resolved;
  const refused = new Set(
    conferred
      .filter(
        ([, capabilities]) =>
          !capabilities.every(
            (capability) =>
              (capability !== "web_search" || nativeWebSearchEnabled) &&
              isConversationToolAllowed(profile, capability),
          ),
      )
      .map(([name]) => name),
  );
  const native = availability.native.filter((name) => !refused.has(name));
  return { ...params, cliToolAvailability: { ...availability, native } };
}

export function keptManagedNativeTools(
  managedNativeTools: readonly string[],
  params: Pick<RunCliAgentParams, "cliToolAvailability">,
  backend: Pick<ResolvedCliBackend, "projectNativeToolAuthority">,
): string[] {
  return managedNativeTools.filter(
    (name) =>
      params.cliToolAvailability?.native.includes(name) &&
      !backend.projectNativeToolAuthority?.([name]).length,
  );
}

export function withCliToolSearch(
  params: RunCliAgentParams,
  nativeToolSearch: string | undefined,
): RunCliAgentParams {
  const availability = params.cliToolAvailability;
  if (
    !nativeToolSearch ||
    params.cliMcpStartup ||
    !availability ||
    params.disableTools ||
    availability.openClaw.length === 0 ||
    !resolveToolSearchConfig(params.config).enabled
  ) {
    return params;
  }
  return {
    ...params,
    cliToolAvailability: { ...availability, discovery: [nativeToolSearch] },
  };
}

export function resolveCliToolAvailabilityHash(
  baseHash: string | undefined,
  availability: RunCliAgentParams["cliToolAvailability"],
): string | undefined {
  return availability
    ? hashCliSessionText(
        JSON.stringify([
          baseHash ?? null,
          availability.native.toSorted(),
          availability.openClaw.toSorted(),
          ...(availability.discovery ? [availability.discovery] : []),
        ]),
      )
    : baseHash;
}
