import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { AsyncContext } from "../shared/async-context.js";
import type { AnyAgentTool } from "./tools/common.js";

type AgentRingZeroToolScope = {
  active: boolean;
  tools: readonly AnyAgentTool[];
};

const activeRingZeroTools = new AsyncContext<AgentRingZeroToolScope>(Symbol("agentRingZeroTools"));

function bindToolToScope(tool: AnyAgentTool, scope: AgentRingZeroToolScope): AnyAgentTool {
  const execute = tool.execute;
  return {
    ...tool,
    execute: async (toolCallId, params, signal, onUpdate) => {
      if (!scope.active) {
        throw Object.assign(
          new Error(`host-scoped tool "${tool.name}" is no longer authorized for this run`),
          { name: "HostScopedAgentToolAuthorizationError", status: 403 },
        );
      }
      return await execute(toolCallId, params, signal, onUpdate);
    },
  };
}

export function runWithAgentRingZeroTools<T>(tools: readonly AnyAgentTool[], run: () => T): T {
  const scope: AgentRingZeroToolScope = { active: true, tools: [] };
  scope.tools = tools.map((tool) => bindToolToScope(tool, scope));
  try {
    const result = activeRingZeroTools.run(scope, run);
    if (isPromiseLike(result)) {
      return Promise.resolve(result).finally(() => {
        scope.active = false;
      }) as T;
    }
    scope.active = false;
    return result;
  } catch (error) {
    scope.active = false;
    throw error;
  }
}

export function getActiveAgentRingZeroTools(): readonly AnyAgentTool[] {
  const scope = activeRingZeroTools.getStore();
  return scope?.active === true ? scope.tools : [];
}

export function mergeAgentRingZeroTools(
  ringZeroTools: readonly AnyAgentTool[],
  tools: AnyAgentTool[],
): AnyAgentTool[] {
  if (ringZeroTools.length === 0) {
    return tools;
  }
  const reservedNames = new Set(ringZeroTools.map((tool) => tool.name));
  return [...ringZeroTools, ...tools.filter((tool) => !reservedNames.has(tool.name))];
}

export function isHostScopedAgentToolActive(toolName: string): boolean {
  const normalizedName = toolName.trim().toLowerCase();
  return (
    normalizedName.length > 0 &&
    getActiveAgentRingZeroTools().some((tool) => tool.name.trim().toLowerCase() === normalizedName)
  );
}
