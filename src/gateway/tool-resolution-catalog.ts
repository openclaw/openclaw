import { filterToolsByMessageProvider } from "../agents/agent-tools.message-provider-policy.js";
import { normalizeToolPolicyName } from "../agents/tool-policy.js";
import type { AnyAgentTool } from "../agents/tools/common.js";

/** Keep core names on collisions, then apply the message-provider filter to both sources. */
export function mergeToolCatalog(
  coreTools: AnyAgentTool[],
  bundledTools: readonly AnyAgentTool[] | undefined,
  messageProvider: string | undefined,
): AnyAgentTool[] {
  const coreToolNames = new Set(coreTools.map((tool) => normalizeToolPolicyName(tool.name)));
  const nonCollidingBundledTools = (bundledTools ?? []).filter(
    (tool) => !coreToolNames.has(normalizeToolPolicyName(tool.name)),
  );
  return filterToolsByMessageProvider(
    nonCollidingBundledTools.length > 0 ? [...coreTools, ...nonCollidingBundledTools] : coreTools,
    messageProvider,
  );
}
