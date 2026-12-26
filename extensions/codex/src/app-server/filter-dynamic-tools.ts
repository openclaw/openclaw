import { toolPolicy } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  codexDynamicToolExclusions,
  normalizeCodexDynamicToolName,
} from "./dynamic-tool-profile.js";

export function filterCodexDynamicTools<T extends { name: string; catalogMode?: string }>(
  tools: T[],
  ...[config, options]: Parameters<typeof codexDynamicToolExclusions>
): T[] {
  const nativeExcluded = codexDynamicToolExclusions({}, options);
  const excluded = new Set(config.codexDynamicToolsExclude?.map(normalizeCodexDynamicToolName));
  return tools.flatMap((tool) =>
    toolPolicy.filterToolOperations([tool], (name) => {
      const normalized = normalizeCodexDynamicToolName(name);
      return (
        !excluded.has(normalized) &&
        (tool.catalogMode === "direct-only" || !nativeExcluded.has(normalized))
      );
    }),
  );
}
