import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  cliBackendSupportsExactToolAvailability,
  resolveCliBackendConfig,
  type ResolvedCliBackend,
} from "./cli-backends.js";
import { detectNodeClaudePlacement, isClaudeServerSideTool } from "./cli-runner/prepare-claude.js";
import { resolveRunEntryCliRuntime } from "./embedded-agent-runner/run-entry-runtime.js";
import type { AgentHarnessExecutionMetadata } from "./harness/execution-environment.js";
import { getRegisteredAgentHarness } from "./harness/registry.js";
import { resolveSessionRuntimeOverrideForProvider } from "./session-runtime-compat.js";
import { resolveEffectiveAgentRuntime } from "./thinking-runtime.js";
import { resolveEffectiveToolFsWorkspaceOnly } from "./tool-fs-policy.js";

export function cliRuntimeExecutionMetadata(
  backend: ResolvedCliBackend,
  execution: {
    nativeTools?: readonly string[];
    toolsDisabled?: boolean;
    nodePlacement?: boolean;
  } = {},
): AgentHarnessExecutionMetadata {
  const exactToolAvailability = cliBackendSupportsExactToolAvailability(backend);
  const toolExecutionMediated =
    execution.toolsDisabled === true ||
    backend.nativeToolMode === "none" ||
    (exactToolAvailability &&
      execution.nativeTools?.every(
        (name) => backend.bundleMcp && isClaudeServerSideTool(backend.id, name),
      ));
  return {
    id: backend.id,
    label: backend.id,
    executionEnvironment: "host-only",
    conversationToolPolicySupport: exactToolAvailability ? "exact" : undefined,
    toolExecutionMediated,
    remoteExecutionSupported:
      execution.nodePlacement === true || (backend.bundleMcp && toolExecutionMediated),
  };
}

export function resolveSessionRuntimeExecutionMetadata(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey?: string;
  provider: string;
  modelId: string;
  sessionEntry?: SessionEntry;
}): AgentHarnessExecutionMetadata | undefined {
  const runtime = resolveEffectiveAgentRuntime({ ...params, mode: "execution" });
  const route = resolveRunEntryCliRuntime({
    config: params.cfg,
    agentId: params.agentId,
    provider: params.provider,
    model: params.modelId,
    authProfileId: params.sessionEntry?.authProfileOverride,
    sessionRuntimeOverride:
      resolveSessionRuntimeOverrideForProvider({
        cfg: params.cfg,
        provider: params.provider,
        entry: params.sessionEntry,
      }) ?? (runtime !== "openclaw" ? runtime : undefined),
    pinnedHarnessId: params.sessionEntry?.agentHarnessId,
  });
  if (!route.useCliExecution) {
    return getRegisteredAgentHarness(runtime)?.harness;
  }
  const backend = resolveCliBackendConfig(route.cliExecutionProvider, params.cfg, {
    agentId: params.agentId,
  });
  if (!backend) {
    return undefined;
  }
  const metadata = cliRuntimeExecutionMetadata(backend);
  const canMediateExecution =
    params.sessionEntry?.execHost !== "node" &&
    backend.bundleMcp &&
    metadata.conversationToolPolicySupport === "exact";
  const nodePlacement =
    Boolean(params.sessionEntry?.execNode?.trim()) &&
    detectNodeClaudePlacement({
      backendId: backend.id,
      execHost: params.sessionEntry?.execHost,
      execNode: params.sessionEntry?.execNode,
    });
  return {
    ...metadata,
    remoteExecutionSupported:
      metadata.remoteExecutionSupported || nodePlacement || canMediateExecution,
    toolExecutionMediated:
      params.sessionEntry?.execHost !== "node" &&
      ((metadata.toolExecutionMediated &&
        !resolveEffectiveToolFsWorkspaceOnly({ cfg: params.cfg, agentId: params.agentId })) ||
        canMediateExecution),
  };
}
