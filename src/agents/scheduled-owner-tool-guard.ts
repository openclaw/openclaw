import { GATEWAY_OWNER_ONLY_CORE_TOOLS } from "../security/dangerous-tools.js";
import { wrapAgentToolExecutionContext } from "./agent-tool-metadata.js";
import { isAutomationsToolName } from "./tools/automations-tool-name.js";
import type { AnyAgentTool } from "./tools/common.js";

const OWNER_ONLY_TOOLS: ReadonlySet<string> = new Set(GATEWAY_OWNER_ONLY_CORE_TOOLS);

function isGuardedOwnerTool(tool: AnyAgentTool): boolean {
  return OWNER_ONLY_TOOLS.has(tool.name) && !isAutomationsToolName(tool.name);
}

export function guardOwnerTool<T extends AnyAgentTool>(tool: T, assertOwnerCurrent: () => void): T {
  if (!isGuardedOwnerTool(tool)) {
    return tool;
  }
  const run = async <R>(operation: () => Promise<R>): Promise<R> => {
    assertOwnerCurrent();
    return await operation();
  };
  return wrapAgentToolExecutionContext(
    tool,
    (...args) => run(() => tool.execute(...args)),
    run,
    (source) => guardOwnerTool(source, assertOwnerCurrent),
  );
}

export function guardScheduledOwnerOnlyTools(
  tools: AnyAgentTool[],
  assertOwnerCurrent: (() => void) | undefined,
): AnyAgentTool[] {
  if (!assertOwnerCurrent) {
    return tools;
  }
  return tools.map((tool) => guardOwnerTool(tool, assertOwnerCurrent));
}
