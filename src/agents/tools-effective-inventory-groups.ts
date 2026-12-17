import { groupPluginRecords as groupRecords } from "../plugins/record-groups.js";
import type {
  EffectiveToolInventoryEntry,
  EffectiveToolInventoryGroup,
} from "./tools-effective-inventory.types.js";

export function buildEffectiveToolInventoryGroups(
  entries: readonly EffectiveToolInventoryEntry[],
): EffectiveToolInventoryGroup[] {
  const groupsBySource = groupRecords(entries, (entry) => entry.source);

  return (
    [
      ["core", "Built-in tools"],
      ["plugin", "Connected tools"],
      ["channel", "Channel tools"],
      ["mcp", "MCP server tools"],
    ] as const
  ).flatMap(([source, label]) => {
    const tools = groupsBySource.get(source);
    return tools ? [{ id: source, label, source, tools }] : [];
  });
}
