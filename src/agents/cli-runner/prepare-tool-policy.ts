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
import { copyToolAllowlist } from "../tool-policy-shared.js";
import { expandToolGroups } from "../tool-policy.js";
import { resolveToolSearchConfig } from "../tool-search-config.js";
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
  runtimeToolsAllowPolicy: string[] | undefined;
  managedNativeTools: readonly string[];
  nativeExecutionTools: readonly string[] | undefined;
}> {
  let { params } = input;
  let runtimeToolsAllowPolicy: string[] | undefined;
  let managedNativeTools: string[] = [];
  if (params.toolsAllow !== undefined) {
    if (params.cliToolAvailability !== undefined) {
      throw new Error(`CLI backend ${input.backendId} received conflicting runtime tool policies`);
    }
    if (resolveCliRuntimeToolsAllow(params.toolsAllow) === undefined) {
      params = { ...params, toolsAllow: undefined };
    } else {
      runtimeToolsAllowPolicy = copyToolAllowlist(params.toolsAllow);
      const fallbackOpenClawTools = expandToolGroups(params.toolsAllow);
      if (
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
  const requesterCapabilities =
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
  const requesterPolicy = requesterCapabilities?.policy;
  if (params.executionMode === "native-tool") {
    const native = params.cliToolAvailability?.native;
    const names = native && input.projectNativeToolAuthority?.(native);
    if (
      !input.canEnforceExactToolAvailability ||
      !native?.length ||
      params.cliToolAvailability?.openClaw.length ||
      params.disableTools ||
      !requesterCapabilities ||
      !names?.length ||
      names.some(
        (name) =>
          !isConversationToolAllowed(requesterCapabilities, name) ||
          (params.toolExecutionAllow !== undefined &&
            applyEmbeddedAttemptToolsAllow([{ name }], copyToolAllowlist(params.toolExecutionAllow))
              .length === 0) ||
          (name === "web_search" && params.toolOverrides?.webSearch === false),
      )
    ) {
      throw new Error("Native tool execution is not allowed by the admitted conversation policy");
    }
    return {
      params,
      runtimeToolsAllowPolicy: undefined,
      managedNativeTools: [],
      nativeExecutionTools: native.filter((name) => !isClaudeServerSideTool(input.backendId, name)),
    };
  }
  const senderRestricted = requesterPolicy?.inheritedToolPolicySource === "sender";
  const delegatedExecution = Boolean(requesterPolicy?.delegatedToolPolicy);
  const workspaceOnly =
    (params.controlOperation === undefined || !input.skipsTurnPreparation) &&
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
  const sandbox = canMediateExecution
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
      !workspaceOnly &&
      (!mediatedExecution || canKeepSandboxServerTools)
        ? (
            input.resolveManagedNativeTools?.({
              config: params.config,
              agentId: input.policyAgentId,
            }) ?? []
          ).filter((name) => !mediatedExecution || isClaudeServerSideTool(input.backendId, name))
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
    nativeExecutionTools: canKeepSandboxServerTools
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
