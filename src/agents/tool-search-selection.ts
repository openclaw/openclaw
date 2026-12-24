import { compileGlobPatterns, matchesAnyGlobPattern } from "./glob-pattern.js";
import { normalizeToolPolicyName } from "./tool-policy-shared.js";
import type { CatalogSource, ToolSearchConfig } from "./tool-search-protocol.js";

const MAX_DIRECT_MCP_SCHEMA_BYTES = 8_192;

export function exceedsDirectMcpSchemaBudget(
  tools: readonly { name: string; description: string; parameters: unknown }[],
): boolean {
  let bytes = 0;
  for (const { name, description, parameters } of tools) {
    bytes += Buffer.byteLength(JSON.stringify({ name, description, parameters }), "utf8");
    if (bytes > MAX_DIRECT_MCP_SCHEMA_BYTES) {
      return true;
    }
  }
  return false;
}

export type ToolSearchSelection = Pick<ToolSearchConfig, "include" | "exclude">;

export function createToolSearchSelectionMatcher(selection: ToolSearchSelection = {}) {
  const compile = (selectors: NonNullable<ToolSearchSelection["include"]>) =>
    selectors.map((selector) => ({
      source: selector.source,
      name:
        selector.name === undefined
          ? undefined
          : compileGlobPatterns({ raw: [selector.name], normalize: normalizeToolPolicyName }),
    }));
  const include = selection.include === undefined ? undefined : compile(selection.include);
  const exclude = compile(selection.exclude ?? []);
  return (tool: { source: CatalogSource; name: string }): boolean => {
    const name = normalizeToolPolicyName(tool.name);
    const matches = (selector: ReturnType<typeof compile>[number]) =>
      (selector.source === undefined || selector.source === tool.source) &&
      (selector.name === undefined || matchesAnyGlobPattern(name, selector.name));
    return (include === undefined || include.some(matches)) && !exclude.some(matches);
  };
}
