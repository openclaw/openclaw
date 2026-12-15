import type { AgentProfileV2Origin, AgentProfileV2Resolved } from "agentprofiles";
import type { CodeModeConfig } from "./code-mode-config.types.js";

export type ModelProfileToolSearchDefaults = {
  enabled: boolean;
  mode: "tools" | "directory";
  searchDefaultLimit: number;
  maxSearchLimit: number;
};

export type ToolDefaultsProjection<T> = Readonly<{
  defaults: Readonly<Partial<T>>;
  origins: Readonly<Partial<Record<keyof T, AgentProfileV2Origin>>>;
}>;

export type PreparedModelProfile = Readonly<{
  resolved: AgentProfileV2Resolved;
  toolSearch?: ToolDefaultsProjection<ModelProfileToolSearchDefaults>;
  codeMode?: ToolDefaultsProjection<CodeModeConfig>;
}>;

export type EmbeddedModelProfile = PreparedModelProfile &
  Required<Pick<PreparedModelProfile, "toolSearch" | "codeMode">>;

export type ProviderModelProfileClassesContext = Readonly<{
  provider: string;
  modelId: string;
  catalogCanonicalModelId?: string;
  runtime: string;
  task: "chat";
  classes: readonly string[];
}>;

export type ProviderModelProfileExtraParamsContext = Readonly<{
  defaults?: Readonly<{
    generation?: Readonly<{ verbosity?: "low" | "medium" | "high" }>;
    tools?: Readonly<{ parallelCalls?: boolean }>;
  }>;
  extraParams: Readonly<Record<string, unknown>>;
}>;

export type ProviderModelProfilePolicy = {
  resolveModelProfileClasses?: (
    ctx: ProviderModelProfileClassesContext,
  ) => readonly string[] | undefined;
  prepareModelProfileExtraParams?: (
    ctx: ProviderModelProfileExtraParamsContext,
  ) => Record<string, unknown>;
};

export type ModelProfileSelection = Readonly<{
  agent?: string;
  defaults?: string;
}>;

export type PreparedCandidateModelProfile = Readonly<{
  modelProfile: PreparedModelProfile;
  selection?: ModelProfileSelection;
  catalogCanonicalModelId?: string;
  policy: ProviderModelProfilePolicy | undefined;
}>;
