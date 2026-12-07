import type { OpenClawConfig } from "../../../config/types.openclaw.js";

export type MutableRecord = Record<string, unknown>;

export type CodexRouteHit = {
  path: string;
  model: string;
  canonicalModel: string;
};

export type CodexRuntimeRouteHit = {
  path: string;
  modelRef: string;
  canonicalModel: string;
  agentId?: string;
};

export type DisabledCodexPluginRouteIssue = Omit<CodexRuntimeRouteHit, "agentId"> & {
  /** True when explicit plugin policy blocks auto-enabling the Codex plugin. */
  repairBlocked: boolean;
};

export type ConfigRouteRepairResult = {
  cfg: OpenClawConfig;
  changes: CodexRouteHit[];
  runtimePolicyChanges: string[];
};

export type CodexSessionRouteRepairSummary = {
  scannedStores: number;
  warnings: string[];
  changes: string[];
  requiresFullDoctor?: boolean;
};
