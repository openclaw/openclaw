import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type {
  resolveMemoryLightDreamingConfig,
  resolveMemoryRemDreamingConfig,
} from "openclaw/plugin-sdk/memory-core-host-status";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { SessionIngestionState } from "./dreaming-ingestion-state.js";
import type { NarrativePhaseData } from "./dreaming-narrative.js";
import type { SessionAdmissionPolicy } from "./session-ingestion.js";
import type { WorkspaceFileMode } from "./workspace-file-mode.js";

export type LightDreamingConfig = ReturnType<typeof resolveMemoryLightDreamingConfig>;
export type RemDreamingConfig = ReturnType<typeof resolveMemoryRemDreamingConfig>;
export type DreamingSweepParams = {
  agentId?: string;
  workspaceDir: string;
  workspaceFileMode?: WorkspaceFileMode;
  pluginConfig?: Record<string, unknown>;
  cfg?: OpenClawConfig;
  logger: Pick<OpenClawPluginApi["logger"], "info" | "warn" | "error">;
  nowMs?: number;
  reportProgress?: (detail?: string) => void;
};
export type DreamingPhaseRunParams<TConfig extends LightDreamingConfig | RemDreamingConfig> =
  DreamingSweepParams & {
    config: TConfig;
    nowMs: number;
    admissionPolicy?: SessionAdmissionPolicy;
  };
export type SessionIngestionParams = Pick<
  DreamingSweepParams,
  "workspaceDir" | "cfg" | "reportProgress"
> & {
  lookbackDays: number;
  nowMs: number;
  timezone?: string;
  state: SessionIngestionState;
  admissionPolicy?: SessionAdmissionPolicy;
};
export type DreamingPhasePreparation = {
  bodyLines: string[];
  keys: string[];
  consideredKeys?: string[];
  logMessage: string;
  data?: NarrativePhaseData;
};
