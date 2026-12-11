const TOOL_ALLOWLIST_INTERSECTION = Symbol.for("openclaw.toolAllowlistIntersection");
type ToolAllowlistWithIntersection = readonly string[] & {
  [TOOL_ALLOWLIST_INTERSECTION]?: readonly string[][];
};

const EXACT_TOOL_PREFIX = "=";

export function exactToolAllowlist(names: readonly string[]): string[] {
  const selectors = names
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name && !name.includes("*") && !name.startsWith("group:"))
    .map((name) => EXACT_TOOL_PREFIX + name);
  return selectors.length ? selectors : [EXACT_TOOL_PREFIX];
}

const isLiteralSelector = (selector: unknown): selector is string =>
  typeof selector === "string" && selector.startsWith(EXACT_TOOL_PREFIX);

export function isExactToolAllowlist(allow?: readonly string[]): boolean {
  return allow?.some(isLiteralSelector) === true;
}

export function exactToolAllowlistNames(allow: readonly string[]): string[] {
  return isExactToolAllowlist(allow)
    ? allow
        .filter(isLiteralSelector)
        .map((selector) => selector.slice(EXACT_TOOL_PREFIX.length))
        .filter(Boolean)
    : [...allow];
}

export type ExactToolGrant = { mode: "exact"; allow: string[] };
export type HarnessToolGrant = { exactToolGrant?: ExactToolGrant };

function copySelectors(allow: readonly string[], convert: (name: string) => string): string[] {
  const restrictions = readToolAllowlistIntersection(allow);
  const result = allow.map(convert);
  return restrictions
    ? attachToolAllowlistIntersection(
        result,
        restrictions.map((list) => list.map(convert)),
      )
    : result;
}

export function copyRuntimeToolAllowlist(allow: readonly string[]) {
  const restrictions = readToolAllowlistIntersection(allow);
  const copy = allow.slice();
  return restrictions
    ? attachToolAllowlistIntersection(
        copy,
        restrictions.map((list) => list.slice()),
      )
    : copy;
}

function containsSelector(allow: string[], test: (name: string) => boolean) {
  return allow.some(test) || readToolAllowlistIntersection(allow)?.some((list) => list.some(test));
}

const quotedSelector = (name: string) => /^[=\\]/u.test(name.trimStart());
const escapedSelector = (name: string) => name.startsWith("\\") && quotedSelector(name.slice(1));

function escapeOrdinary(name: string) {
  return quotedSelector(name) ? "\\" + name : name;
}

export function ordinaryRuntimeToolList(allow?: string[]) {
  return allow && containsSelector(allow, quotedSelector)
    ? copySelectors(allow, escapeOrdinary)
    : allow;
}

export function ordinaryToolPolicyNames(allow: string[]) {
  return containsSelector(allow, escapedSelector)
    ? copySelectors(allow, (name) => (escapedSelector(name) ? name.slice(1) : name))
    : allow;
}

export function harnessRuntimeToolList(
  allow: readonly string[] | undefined,
  grant?: ExactToolGrant,
) {
  if (grant === undefined) {
    return allow && copySelectors(allow, escapeOrdinary);
  }
  if (
    (allow?.length ?? 0) > 0 ||
    grant?.mode !== "exact" ||
    !Array.isArray(grant.allow) ||
    !grant.allow.every((name) => typeof name === "string")
  ) {
    throw new TypeError("Invalid exact tool grant");
  }
  return exactToolAllowlist(grant.allow);
}

export function harnessToolSurfaceInput<
  T extends { runtimeToolAllowlist?: readonly string[]; exactToolGrant?: ExactToolGrant },
>(input: T) {
  const { exactToolGrant, ...options } = input;
  return {
    ...options,
    runtimeToolAllowlist: harnessRuntimeToolList(input.runtimeToolAllowlist, exactToolGrant),
  };
}

export function projectHarnessToolGrant(allow: string[] | undefined): {
  toolsAllow: string[] | undefined;
  exactToolGrant?: ExactToolGrant;
} {
  return allow && isExactToolAllowlist(allow)
    ? { toolsAllow: [], exactToolGrant: { mode: "exact", allow: exactToolAllowlistNames(allow) } }
    : { toolsAllow: allow && ordinaryToolPolicyNames(allow), exactToolGrant: undefined };
}

export function projectHarnessToolSurface<T extends { runtimeToolAllowlist?: string[] }>(
  surface: T,
): T & HarnessToolGrant {
  if (!surface.runtimeToolAllowlist) {
    return surface;
  }
  const { toolsAllow, exactToolGrant } = projectHarnessToolGrant(surface.runtimeToolAllowlist);
  return {
    ...surface,
    runtimeToolAllowlist: toolsAllow,
    ...(exactToolGrant && { exactToolGrant }),
  };
}

export function cronRuntimeToolPolicy(allow?: string[]) {
  return allow === undefined
    ? undefined
    : isExactToolAllowlist(allow)
      ? { mode: "exact" as const, allow: exactToolAllowlistNames(allow) }
      : { allow: ordinaryToolPolicyNames(allow) };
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
  toolsAllow: readonly string[],
): readonly string[][] | undefined {
  return (toolsAllow as ToolAllowlistWithIntersection)[TOOL_ALLOWLIST_INTERSECTION];
}
