import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type {
  resolveMemoryLightDreamingConfig,
  resolveMemoryRemDreamingConfig,
} from "openclaw/plugin-sdk/memory-core-host-status";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { SessionAdmissionPolicy } from "./session-ingestion.js";
import type { ShortTermRecallEntry } from "./short-term-promotion-types.js";
import type { WorkspaceFileMode } from "./workspace-file-mode.js";

export type NarrativePhaseData = {
  phase: "light" | "deep" | "rem";
  snippets: string[];
  themes?: string[];
  promotions?: string[];
  currentDate?: string;
  recentDiaryEntries?: string[];
  sourceEntryKeys?: readonly string[];
};

export type PreparedDreamNarrative = {
  data: NarrativePhaseData;
  model?: string;
  timezone?: string;
};

export type DreamingRecallEntry = ShortTermRecallEntry & { citationPath?: string | null };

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
    sourceFiles: {
      readText: (file: string) => Promise<string | undefined>;
      select: (entries: ShortTermRecallEntry[]) => Promise<DreamingRecallEntry[]>;
    };
    config: TConfig;
    nowMs: number;
    admissionPolicy?: SessionAdmissionPolicy;
  };
export type DreamingPhasePreparation = {
  bodyLines: string[];
  keys: string[];
  consideredKeys?: string[];
  logMessage: string;
  data?: NarrativePhaseData;
};
