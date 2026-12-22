import type { Tool as SdkTool } from "@github/copilot-sdk";
import {
  applyEmbeddedAttemptToolsAllow,
  type AnyAgentTool,
} from "openclaw/plugin-sdk/agent-harness-runtime";

export function createStubToolBridge(
  sdkTools: SdkTool[] = [],
  sourceTools: AnyAgentTool[] = [],
  extras: { cleanup?: () => void; codeModeEngaged?: boolean } = {},
) {
  return {
    ...extras,
    promptToolPolicy: {
      apply: (params: { toolsAllow?: string[]; forceToolNames?: readonly string[] } = {}) => {
        const allowed = applyEmbeddedAttemptToolsAllow(sdkTools, params.toolsAllow);
        const names = new Set([
          ...allowed.map((tool) => tool.name),
          ...(params.forceToolNames ?? []),
        ]);
        const tools = sdkTools.filter((tool) => names.has(tool.name));
        return { tools, callableToolNames: tools.map((tool) => tool.name) };
      },
    },
    sourceTools,
  };
}
