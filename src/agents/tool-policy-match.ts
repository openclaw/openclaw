import { pruneMapToMaxSize } from "../infra/map-size.js";
import { TOOL_NAME_SEPARATOR } from "./agent-bundle-mcp-names.js";
import { compileGlobPatterns, matchesAnyGlobPattern } from "./glob-pattern.js";
import type { SandboxToolPolicy } from "./sandbox/types.js";
/**
 * Runtime matcher for sandbox tool policies. Deny patterns always win, then
 * an empty allow list means "allow everything not denied".
 */
import {
  createToolExecutionMatcher,
  expandToolGroups,
  isToolExecutionAllowlist,
  normalizeToolPolicyName,
  readToolAllowlistIntersection,
} from "./tool-policy-shared.js";

const MAX_COMPILED_TOOL_POLICIES = 256;
const compiledToolPatterns = new Map<string, ReturnType<typeof compileGlobPatterns>>();
const emptyToolPatterns: ReturnType<typeof compileGlobPatterns> = [];

function compileToolPolicyPatterns(patterns: string[] | undefined) {
  if (!patterns?.length) {
    return emptyToolPatterns;
  }
  const expanded = expandToolGroups(patterns);
  const key = JSON.stringify(expanded);
  let compiled = compiledToolPatterns.get(key);
  if (!compiled) {
    compiled = compileGlobPatterns({ raw: expanded, normalize: normalizeToolPolicyName });
    compiledToolPatterns.set(key, compiled);
    pruneMapToMaxSize(compiledToolPatterns, MAX_COMPILED_TOOL_POLICIES);
  }
  return compiled;
}

/** Exclude a server before discovery only when every tool in its namespace is denied. */
export function createMcpServerToolDenyMatcher(toolDenylist?: string[]) {
  const denials = toolDenylist?.map(normalizeToolPolicyName) ?? [];
  const denyAll = denials.includes("bundle-mcp") || denials.includes("group:plugins");
  const namespaces = compileGlobPatterns({
    // A matched prefix covers arbitrary tool suffixes only with a trailing wildcard.
    raw: denials.filter((pattern) => pattern.endsWith("*")),
    normalize: normalizeToolPolicyName,
  });
  return (safeServerName: string): boolean =>
    denyAll ||
    matchesAnyGlobPattern(
      normalizeToolPolicyName(safeServerName + TOOL_NAME_SEPARATOR),
      namespaces,
    );
}

/** Snapshot one synchronous filtering operation; execution checks must prepare current policy. */
export function createToolPolicyMatcher(
  policy?: SandboxToolPolicy,
  writeAllowsApplyPatch = true,
): (name: string) => boolean {
  if (!policy) {
    return () => true;
  }
  const restrictions = policy.allow && readToolAllowlistIntersection(policy.allow);
  if (restrictions) {
    const matchers = restrictions.map((allow) =>
      allow.length > 0
        ? createToolPolicyMatcher({ ...policy, allow }, writeAllowsApplyPatch)
        : () => false,
    );
    return (name) => matchers.every((matches) => matches(name));
  }
  if (isToolExecutionAllowlist(policy.allow)) {
    const allowed = createToolExecutionMatcher(policy.allow ?? []);
    const notDenied = createToolPolicyMatcher({ deny: policy.deny });
    return (name) => allowed(name) && notDenied(name);
  }
  const deny = compileToolPolicyPatterns(policy.deny);
  const allow = compileToolPolicyPatterns(policy.allow);
  return (name: string) => {
    const normalized = normalizeToolPolicyName(name);
    // Shipped wildcard policies (for example tool_*) also govern the renamed dispatcher.
    const legacyDispatcher = normalized === "dispatch_action";
    if (
      matchesAnyGlobPattern(normalized, deny) ||
      (legacyDispatcher && matchesAnyGlobPattern("tool_call", deny))
    ) {
      return false;
    }
    if (allow.length === 0) {
      return true;
    }
    if (
      matchesAnyGlobPattern(normalized, allow) ||
      (legacyDispatcher && matchesAnyGlobPattern("tool_call", allow))
    ) {
      return true;
    }
    // Code Mode shipped whole skill reads under the ordinary read grant.
    // The separately named tool keeps that grant; explicit denials still win.
    if (
      normalized === "skills_read" &&
      matchesAnyGlobPattern("read", allow) &&
      !matchesAnyGlobPattern("read", deny)
    ) {
      return true;
    }
    // Runtime policy historically treats `write` as covering `apply_patch`.
    // Construction planning can disable that compatibility to avoid selecting a shell factory.
    if (
      writeAllowsApplyPatch &&
      normalized === "apply_patch" &&
      matchesAnyGlobPattern("write", allow) &&
      !matchesAnyGlobPattern("write", deny)
    ) {
      return true;
    }
    return false;
  };
}

export function isToolAllowedByPolicyName(name: string, policy?: SandboxToolPolicy): boolean {
  return createToolPolicyMatcher(policy)(name);
}

/** Runtime caps deny empty lists and preserve every independently merged restriction. */
export function createRuntimeToolMatcher(
  toolsAllow?: readonly string[],
  writeAllowsApplyPatch = true,
) {
  const matchers = (
    toolsAllow === undefined ? [] : (readToolAllowlistIntersection(toolsAllow) ?? [toolsAllow])
  ).map((allow) =>
    isToolExecutionAllowlist(allow)
      ? createToolExecutionMatcher(allow)
      : allow.length > 0
        ? createToolPolicyMatcher({ allow: [...allow] }, writeAllowsApplyPatch)
        : () => false,
  );
  return (name: string) => matchers.every((matches) => matches(name));
}

export function isRuntimeToolAllowed(name: string, toolsAllow?: readonly string[]): boolean {
  return createRuntimeToolMatcher(toolsAllow)(name);
}

export function isToolAllowedByPolicies(
  name: string,
  policies: Array<SandboxToolPolicy | undefined>,
) {
  return policies.every((policy) => isToolAllowedByPolicyName(name, policy));
}
