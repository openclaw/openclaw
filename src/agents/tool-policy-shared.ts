import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { exactToolGrant, isExactToolGrant, type ToolGrant } from "../shared/tool-grant.js";
import {
  IMPLICIT_ALLOW_ALL_FROM_ALSO_ALLOW,
  pickSandboxToolPolicy,
  type SandboxToolPolicyConfig,
} from "./sandbox-tool-policy.js";
import type { SandboxToolPolicy } from "./sandbox/types.js";
import { CORE_TOOL_GROUPS } from "./tool-catalog.js";

export { resolveCoreToolProfilePolicy as resolveToolProfilePolicy } from "./tool-catalog.js";
export type { ToolProfileId } from "./tool-catalog.js";

const TOOL_NAME_ALIASES = new Map<string, string>([
  ["bash", "exec"],
  ["apply-patch", "apply_patch"],
  ["tool_call", "dispatch_action"],
  ["cron", "automations"],
]);

const TOOL_ALLOWLIST_INTERSECTION = Symbol.for("openclaw.toolAllowlistIntersection");
const TOOL_EXECUTION_ALLOWLIST = Symbol.for("openclaw.toolExecutionAllowlist");
type ToolAllowlistWithIntersection = readonly string[] & {
  [TOOL_ALLOWLIST_INTERSECTION]?: readonly string[][];
  [TOOL_EXECUTION_ALLOWLIST]?: true;
};

const TOOL_GROUPS: Record<string, string[]> = { ...CORE_TOOL_GROUPS };

export function attachToolExecutionAllowlist(toolsAllow: string[]): string[] {
  Object.defineProperty(toolsAllow, TOOL_EXECUTION_ALLOWLIST, { value: true });
  return toolsAllow;
}

export function isToolExecutionAllowlist(
  toolsAllow: ToolAllowlistWithIntersection | undefined,
): boolean {
  return toolsAllow?.[TOOL_EXECUTION_ALLOWLIST] === true;
}

export function attachToolAllowlistIntersection(
  toolsAllow: string[],
  restrictions: readonly string[][],
): string[] {
  Object.defineProperty(toolsAllow, TOOL_ALLOWLIST_INTERSECTION, {
    configurable: true,
    enumerable: false,
    value: restrictions,
  });
  return toolsAllow;
}

export function readToolAllowlistIntersection(
  toolsAllow: ToolGrant<readonly string[]>,
): readonly string[][] | undefined {
  if (isExactToolGrant(toolsAllow)) {
    return undefined;
  }
  return (toolsAllow as ToolAllowlistWithIntersection)[TOOL_ALLOWLIST_INTERSECTION];
}

export function intersectToolPolicies(
  policy: SandboxToolPolicyConfig | undefined,
  ceiling: SandboxToolPolicyConfig | undefined,
): SandboxToolPolicy | undefined {
  if (!policy || !ceiling) {
    const only = policy ?? ceiling;
    return only?.alsoAllow ? pickSandboxToolPolicy(only) : only;
  }
  const policies = [policy, ceiling].flatMap((entry) => pickSandboxToolPolicy(entry) ?? []);
  const limits = policies.flatMap(({ allow }) => {
    if (!allow) {
      return [];
    }
    return (
      readToolAllowlistIntersection(allow) ??
      (allow.length > 0 || isToolExecutionAllowlist(allow) ? [allow] : [])
    );
  });
  const deny = policies.flatMap((entry) => entry.deny ?? []);
  return pickSandboxToolPolicy({
    allow: limits.length > 0 ? attachToolAllowlistIntersection(limits.flat(), limits) : undefined,
    deny: deny.length > 0 ? deny : undefined,
    [IMPLICIT_ALLOW_ALL_FROM_ALSO_ALLOW]: policies.some(
      (entry) => IMPLICIT_ALLOW_ALL_FROM_ALSO_ALLOW in entry,
    ),
  });
}

export function copyToolGrant(grant: ToolGrant<readonly string[]>): ToolGrant;
export function copyToolGrant(
  grant: ToolGrant<readonly string[]> | undefined,
): ToolGrant | undefined;
export function copyToolGrant(
  grant: ToolGrant<readonly string[]> | undefined,
): ToolGrant | undefined {
  if (!grant) {
    return undefined;
  }
  if (isExactToolGrant(grant)) {
    return exactToolGrant([...grant.allow]);
  }
  const copy = [...grant];
  const restrictions = readToolAllowlistIntersection(grant);
  return restrictions
    ? attachToolAllowlistIntersection(
        copy,
        restrictions.map((list) => list.slice()),
      )
    : copy;
}

export function formatToolExecutionGatedMessage(
  toolName: string,
  allowNames: readonly string[],
): string {
  const allowed = allowNames.length > 0 ? allowNames.join(", ") : "the tools named in your task";
  return `${toolName} is not available in this background run. Use ${allowed} instead; do not retry ${toolName}.`;
}

export function isToolExecutionAllowed(allowNames: readonly string[], toolName: string): boolean {
  const target = normalizeToolPolicyName(toolName);
  return allowNames.some((name) => normalizeToolPolicyName(name) === target);
}

export function canReadInstalledSkills(allowNames: readonly string[] | undefined): boolean {
  return (
    !allowNames ||
    isToolExecutionAllowed(allowNames, "read") ||
    isToolExecutionAllowed(allowNames, "skills_read")
  );
}

export function explicitlyGrantsSkillRead(grant: {
  toolExecutionAllow?: readonly string[];
  toolsAllow?: readonly string[];
}): boolean {
  return isToolExecutionAllowed(grant.toolExecutionAllow ?? grant.toolsAllow ?? [], "skills_read");
}

export function createToolExecutionMatcher(allowNames: readonly string[]) {
  const allowed = new Set(allowNames.map(normalizeToolPolicyName));
  return (toolName: string) => allowed.has(normalizeToolPolicyName(toolName));
}

export function normalizeToolPolicyName(name: string): string {
  const normalized = normalizeLowercaseStringOrEmpty(name);
  return TOOL_NAME_ALIASES.get(normalized) ?? normalized;
}

export function findConfiguredToolAlias(entries: readonly string[] | undefined, name: string) {
  const canonical = normalizeToolPolicyName(name);
  if (!entries || entries.some((entry) => normalizeLowercaseStringOrEmpty(entry) === canonical)) {
    return undefined;
  }
  return entries
    .find((entry) => TOOL_NAME_ALIASES.get(normalizeLowercaseStringOrEmpty(entry)) === canonical)
    ?.trim();
}

export function couldNormalizeToolNamePrefixToAllowedTool(
  prefix: string,
  allowedToolNames: Set<string>,
): boolean {
  const normalizedPrefix = normalizeLowercaseStringOrEmpty(prefix);
  if (!normalizedPrefix) {
    return false;
  }

  const allowed = new Set<string>();
  for (const toolName of allowedToolNames) {
    const foldedToolName = normalizeLowercaseStringOrEmpty(toolName);
    const normalizedToolName = TOOL_NAME_ALIASES.get(foldedToolName) ?? foldedToolName;
    if (normalizedToolName) {
      allowed.add(normalizedToolName);
    }
    if (foldedToolName) {
      allowed.add(foldedToolName);
    }
    if (
      normalizedToolName.startsWith(normalizedPrefix) ||
      foldedToolName.startsWith(normalizedPrefix)
    ) {
      return true;
    }
  }

  const resolvedPrefix = TOOL_NAME_ALIASES.get(normalizedPrefix) ?? normalizedPrefix;
  if (resolvedPrefix !== normalizedPrefix) {
    for (const toolName of allowed) {
      if (toolName.startsWith(resolvedPrefix)) {
        return true;
      }
    }
  }

  for (const [alias, toolName] of TOOL_NAME_ALIASES) {
    if (alias.startsWith(normalizedPrefix) && allowed.has(toolName)) {
      return true;
    }
  }
  return false;
}

export function normalizeToolList(list?: string[]) {
  if (!list) {
    return [];
  }
  return list.map(normalizeToolPolicyName).filter(Boolean);
}

export function expandToolGroups(list?: string[]) {
  const normalized = normalizeToolList(list);
  const expanded: string[] = [];
  for (const value of normalized) {
    const group = Object.hasOwn(TOOL_GROUPS, value) ? TOOL_GROUPS[value] : undefined;
    if (group) {
      expanded.push(...group);
      continue;
    }
    expanded.push(value);
  }
  return uniqueStrings(expanded);
}
