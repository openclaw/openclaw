import { type ToolGrant, isExactToolGrant } from "../../shared/tool-grant.js";
import { normalizeToolPolicyName, readToolAllowlistIntersection } from "../tool-policy.js";
import type { RunCliAgentParams } from "./types.js";

export function normalizeCliToolName(toolName: string): string {
  return normalizeToolPolicyName(
    toolName.replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2").replace(/([a-z0-9])([A-Z])/g, "$1_$2"),
  );
}

export function resolveCliRuntimeToolsAllow(toolsAllow?: ToolGrant): ToolGrant | undefined {
  if (toolsAllow === undefined || isExactToolGrant(toolsAllow)) {
    return toolsAllow;
  }
  const restrictions = readToolAllowlistIntersection(toolsAllow) ?? [toolsAllow];
  const unrestricted = restrictions.every((list) =>
    list.some((name) => normalizeToolPolicyName(name) === "*"),
  );
  return unrestricted ? undefined : toolsAllow;
}

export function isCliNativeToolCallable(
  run: Pick<RunCliAgentParams, "cliToolAvailability" | "toolExecutionAllow">,
  toolName: string,
): boolean {
  if (run.toolExecutionAllow) {
    return false;
  }
  return !run.cliToolAvailability || run.cliToolAvailability.native.includes(toolName);
}
