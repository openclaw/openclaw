import type { ResolvedCliBackend } from "../cli-backends.js";
import { isToolExecutionAllowed } from "../tool-policy-shared.js";
import { normalizeToolPolicyName, readToolAllowlistIntersection } from "../tool-policy.js";
import type { RunCliAgentParams } from "./types.js";

export function normalizeCliToolName(toolName: string): string {
  return normalizeToolPolicyName(
    toolName.replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2").replace(/([a-z0-9])([A-Z])/g, "$1_$2"),
  );
}

export function resolveCliRuntimeToolsAllow(toolsAllow?: string[]): string[] | undefined {
  if (toolsAllow === undefined) {
    return toolsAllow;
  }
  const restrictions = readToolAllowlistIntersection(toolsAllow) ?? [toolsAllow];
  const unrestricted = restrictions.every((list) =>
    list.some((name) => normalizeToolPolicyName(name) === "*"),
  );
  return unrestricted ? undefined : toolsAllow;
}

export function isCliNativeToolCallable(
  run: Pick<
    RunCliAgentParams,
    "cliToolAvailability" | "trustedInternalHandoff" | "toolExecutionAllow" | "executionMode"
  >,
  toolName: string,
  backend: Pick<ResolvedCliBackend, "projectNativeToolAuthority">,
): boolean {
  if (run.toolExecutionAllow) {
    if (run.executionMode !== "native-tool") {
      return false;
    }
    const capabilities = backend.projectNativeToolAuthority?.([toolName]);
    const restrictions = readToolAllowlistIntersection(run.toolExecutionAllow) ?? [
      run.toolExecutionAllow,
    ];
    if (
      !capabilities?.length ||
      !restrictions.every((allow) =>
        capabilities.every((capability) => isToolExecutionAllowed(allow, capability)),
      )
    ) {
      return false;
    }
  }
  if (!run.cliToolAvailability) {
    return true;
  }
  return (
    run.cliToolAvailability.native.includes(toolName) &&
    !(run.trustedInternalHandoff && backend.projectNativeToolAuthority?.([toolName]).length)
  );
}
