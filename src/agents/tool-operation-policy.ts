import { wrapAgentToolExecutionContext } from "./agent-tool-metadata.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import type { SandboxToolPolicy } from "./sandbox/types.js";
import { bindToolPolicyNames, boundToolOperations } from "./tool-operation-identity.js";
import { withToolOperationCap } from "./tool-operation-scope.js";
import { createToolPolicyMatcher } from "./tool-policy-match.js";
type Named = { name: string };
function executable<T extends Named>(tool: T): tool is T & AnyAgentTool {
  return "execute" in tool && typeof tool.execute === "function";
}

/** Intersect this handle's policy identities. A grouped tool never matches by alias. */
export function restrictToolOperations<T extends Named>(
  tool: T,
  matches: (name: string) => boolean,
  aliases?: readonly string[],
): T | undefined {
  const current = boundToolOperations(tool);
  if (!current) {
    return matches(tool.name) || aliases?.some(matches) ? tool : undefined;
  }
  const allowed = current.filter(matches);
  if (!allowed.length || !executable(tool)) {
    return undefined;
  }
  if (current.length === allowed.length) {
    return tool;
  }
  const cap = new Set(allowed);
  const run = <R>(fn: () => Promise<R>) => withToolOperationCap(cap, fn);
  const wrap = <U extends AnyAgentTool>(source: U): U =>
    bindToolPolicyNames(
      wrapAgentToolExecutionContext(
        source,
        (...args) => run(() => source.execute(...args)),
        run,
        wrap,
      ),
      allowed,
    );
  return wrap(tool);
}
export function filterToolEntries<E, T extends Named>(
  entries: readonly E[],
  toolOf: (entry: E) => T,
  withTool: (entry: E, tool: T) => E,
  matches: (name: string) => boolean,
  aliases?: (tool: T) => readonly string[],
): E[] {
  return entries.flatMap((entry) => {
    const source = toolOf(entry);
    const tool = restrictToolOperations(source, matches, aliases?.(source));
    return tool ? [source === tool ? entry : withTool(entry, tool)] : [];
  });
}

export function filterToolOperations<T extends Named>(
  tools: readonly T[],
  matches: (name: string) => boolean,
  aliases?: (tool: T) => readonly string[],
): T[] {
  return tools.flatMap((tool) => restrictToolOperations(tool, matches, aliases?.(tool)) ?? []);
}

/** Filter runtime tools by policy without rebuilding its patterns for each tool. */
export function filterToolsByPolicy<TTool extends { name: string }>(
  tools: TTool[],
  policy?: SandboxToolPolicy,
): TTool[] {
  if (!policy) {
    return tools;
  }
  if (tools.length === 0) {
    return [];
  }
  const matches = createToolPolicyMatcher(policy);
  return filterToolOperations(tools, matches);
}
