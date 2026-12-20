import type { ToolRepeatableTarget } from "@openclaw/agent-core";
import { classifyAgentToolSource } from "../plugins/tool-metadata.js";
import type { ToolSearchCatalogEntry } from "./tool-search-types.js";
import type { AnyAgentTool } from "./tools/common.js";

const CORE_TOOL_CATALOG_FAMILIES: Readonly<Record<string, readonly string[]>> = {
  delegation: ["sessions_spawn", "subagents", "agents_wait"],
};
const CORE_TOOL_CATALOG_FAMILY = new Map(
  Object.entries(CORE_TOOL_CATALOG_FAMILIES).flatMap(([family, names]) =>
    names.map((name) => [name, family] as const),
  ),
);

export function createFamilyVisibility(params: {
  tools: readonly AnyAgentTool[];
  catalogsTool: (tool: AnyAgentTool) => boolean;
  isVisibleCatalogTool?: (tool: AnyAgentTool) => boolean;
}): (tool: AnyAgentTool) => boolean {
  const coreFamily = (tool: AnyAgentTool) => {
    const { source, sourceName } = classifyAgentToolSource(tool);
    return source === "openclaw" && sourceName === "core"
      ? CORE_TOOL_CATALOG_FAMILY.get(tool.name)
      : undefined;
  };
  const nameCounts = new Map<string, number>();
  const visibleFamilies = new Set<string>();
  for (const tool of params.tools) {
    nameCounts.set(tool.name, (nameCounts.get(tool.name) ?? 0) + 1);
    const family = coreFamily(tool);
    if (family && (!params.catalogsTool(tool) || params.isVisibleCatalogTool?.(tool) === true)) {
      visibleFamilies.add(family);
    }
  }
  return (tool) => {
    const family = coreFamily(tool);
    return (
      params.isVisibleCatalogTool?.(tool) === true ||
      (family !== undefined && visibleFamilies.has(family) && nameCounts.get(tool.name) === 1)
    );
  };
}

export function dispatchRepeatable(
  entries: readonly ToolSearchCatalogEntry[],
): AnyAgentTool["repeatable"] {
  const nameCounts = new Map<string, number>();
  for (const entry of entries) {
    nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1);
  }
  const targets: Record<string, ToolRepeatableTarget> = {};
  const aliases: Record<string, string> = {};
  for (const { id, name, source, tool } of entries) {
    const repeatable = source === "openclaw" && "repeatable" in tool ? tool.repeatable : undefined;
    if (repeatable === undefined) {
      continue;
    }
    if (repeatable !== true && "dispatch" in repeatable) {
      continue;
    }
    targets[id] = repeatable;
    if (nameCounts.get(name) === 1 && name !== id) {
      aliases[name] = id;
    }
  }
  return Object.keys(targets).length > 0 ? { dispatch: { targets, aliases } } : undefined;
}
