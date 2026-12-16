import { getGlobalHookRunnerRegistry } from "../plugins/hook-runner-global-state.js";
import { getToolHookMatcherScope } from "../plugins/hooks.js";
import { getTrustedToolPolicyMatcherScope } from "../plugins/trusted-tool-policy.js";
import type { ResolvedExecDefaults } from "./exec-defaults.js";
import type { AnyAgentTool } from "./tools/common.js";

export function resolveGatewayExecAuthority(
  options: { unverifiedExecutionPolicy?: true } | undefined,
  coreTools: readonly AnyAgentTool[],
  callableTools: readonly AnyAgentTool[],
): "gateway-host" | undefined {
  return !options?.unverifiedExecutionPolicy &&
    callableTools.some((tool) => tool.name === "exec" && coreTools.includes(tool))
    ? "gateway-host"
    : undefined;
}

export function hasUnrestrictedGatewayExecution(params: {
  execAuthority: "gateway-host" | undefined;
  execPolicy: Pick<ResolvedExecDefaults, "effectiveHost" | "security" | "ask">;
  sandboxed?: boolean;
  workspaceOnly?: boolean;
}): boolean {
  return (
    params.execAuthority === "gateway-host" &&
    params.sandboxed !== true &&
    params.workspaceOnly !== true &&
    isUnrestrictedGatewayExecPolicy(params.execPolicy)
  );
}

export function isUnrestrictedGatewayExecPolicy(
  policy: Pick<ResolvedExecDefaults, "effectiveHost" | "security" | "ask">,
): boolean {
  return (
    policy.effectiveHost === "gateway" &&
    policy.security === "full" &&
    policy.ask === "off" &&
    !hasGatewayExecPolicyGate()
  );
}

export function hasGatewayExecPolicyGate(): boolean {
  return hasGatewayToolPolicyGate("exec");
}

export function hasGatewayToolPolicyGate(toolName: string): boolean {
  const registry = getGlobalHookRunnerRegistry();
  if (!registry) {
    return false;
  }
  return [
    getToolHookMatcherScope(registry, "before_tool_call"),
    getTrustedToolPolicyMatcherScope(registry),
  ].some((scope) => scope?.matchAll || scope?.toolNames.includes(toolName));
}
