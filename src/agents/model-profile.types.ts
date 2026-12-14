import type { AgentProfileV2Origin, AgentProfileV2Resolved } from "agentprofiles";

export type ModelProfileToolSearchDefaults = {
  enabled: boolean;
  mode: "tools" | "directory";
  searchDefaultLimit: number;
  maxSearchLimit: number;
};

export type ToolSearchProjection = Readonly<{
  defaults: Readonly<Partial<ModelProfileToolSearchDefaults>>;
  origins: Readonly<Partial<Record<keyof ModelProfileToolSearchDefaults, AgentProfileV2Origin>>>;
}>;

export type PreparedModelProfile = Readonly<{
  resolved: AgentProfileV2Resolved;
  toolSearch?: ToolSearchProjection;
}>;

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
    cache?: Readonly<{ retention?: "none" | "short" | "long" }>;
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
