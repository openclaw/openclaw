import { ordinaryToolPolicyNames } from "../shared/runtime-tool-allowlist.js";
import { TOOL_NAME_SEPARATOR } from "./agent-bundle-mcp-names.js";
import { compileGlobPatterns, matchesAnyGlobPattern } from "./glob-pattern.js";
import type { SandboxToolPolicy } from "./sandbox/types.js";
/**
 * Runtime matcher for sandbox tool policies. Deny patterns always win, then
 * an empty allow list means "allow everything not denied".
 */
import {
  expandToolGroups,
  isExactToolAllowlist,
  exactToolAllowlistNames,
  exactToolAllowlist,
  attachToolAllowlistIntersection,
  normalizeToolPolicyName,
  readToolAllowlistIntersection,
} from "./tool-policy-shared.js";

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

function matchExactToolNames(names: readonly string[]): (name: string) => boolean {
  const allowed = new Set(names.map((name) => name.trim().toLowerCase()));
  return (name) => allowed.has(name.trim().toLowerCase());
}

/** Snapshot one synchronous filtering operation; execution checks must prepare current policy. */
export function createToolPolicyMatcher(
  policy?: SandboxToolPolicy & { mode?: "exact" },
  writeAllowsApplyPatch = true,
): (name: string) => boolean {
  if (!policy) {
    return () => true;
  }
  if (policy.mode === "exact") {
    const allowed = matchExactToolNames(policy.allow ?? []);
    const notDenied = createToolPolicyMatcher({ deny: policy.deny });
    return (name) => allowed(name) && notDenied(name);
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
  const deny = compileGlobPatterns({
    raw: expandToolGroups(policy.deny ?? []),
    normalize: normalizeToolPolicyName,
  });
  const allow = compileGlobPatterns({
    raw: expandToolGroups(policy.allow ?? []),
    normalize: normalizeToolPolicyName,
  });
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
  if (!toolsAllow) {
    return () => true;
  }
  const restrictions = readToolAllowlistIntersection(toolsAllow) ?? [toolsAllow];
  const matchers = restrictions.map((allow) => {
    if (isExactToolAllowlist(allow)) {
      return matchExactToolNames(exactToolAllowlistNames(allow));
    }
    return allow.length
      ? createToolPolicyMatcher(
          { allow: ordinaryToolPolicyNames(allow.slice()) },
          writeAllowsApplyPatch,
        )
      : () => false;
  });
  return (name: string) => matchers.every((matches) => matches(name));
}

export function intersectSessionEventToolsAllow(
  ...allowlists: Array<readonly string[] | undefined>
): string[] | undefined {
  const restrictions = allowlists.flatMap((allow) =>
    allow === undefined
      ? []
      : (readToolAllowlistIntersection(allow) ?? [allow]).map((restriction) => restriction.slice()),
  );
  if (restrictions.length === 0) {
    return undefined;
  }
  const matchers = restrictions.map((restriction) => createRuntimeToolMatcher(restriction));
  const exact = restrictions.find(isExactToolAllowlist);
  if (exact) {
    return exactToolAllowlist(
      exactToolAllowlistNames(exact).filter((name) => matchers.every((matches) => matches(name))),
    );
  }
  const candidates = [
    ...new Set(
      restrictions
        .flat()
        .flatMap((entry) =>
          normalizeToolPolicyName(entry).startsWith("group:") ? expandToolGroups([entry]) : [entry],
        ),
    ),
  ].filter((name) => matchers.every((matches) => matches(name)));
  return attachToolAllowlistIntersection(candidates, restrictions);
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
