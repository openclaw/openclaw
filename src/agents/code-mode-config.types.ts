import type { AgentToolSurfacePresentation } from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";

// Profile preparation needs the unresolved "auto" option without importing
// execution state, which already depends on the prepared tool surface.
export type CodeModeConfig = Omit<AgentToolSurfacePresentation["codeMode"], "enabled"> & {
  enabled: boolean | "auto";
};

export type CodeModeExecBudget = readonly [
  timeoutMs: number,
  maxOutputBytes: number,
  inboxBytes: number,
];
