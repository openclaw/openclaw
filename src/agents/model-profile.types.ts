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

/** Pure provider facts used before the host selects one model profile. */
export type ProviderModelProfileClassesContext = Readonly<{
  provider: string;
  modelId: string;
  /** Backing identity declared on the selected catalog row, when present. */
  catalogCanonicalModelId?: string;
  runtime: string;
  task: "chat";
  classes: readonly string[];
}>;

/** Validated portable defaults; the provider owns their request-field spelling. */
export type ProviderModelProfileExtraParamsContext = Readonly<{
  defaults?: Readonly<{
    generation?: Readonly<{ verbosity?: "low" | "medium" | "high" }>;
    tools?: Readonly<{ parallelCalls?: boolean }>;
  }>;
  extraParams: Readonly<Record<string, unknown>>;
}>;

export type ProviderModelProfilePolicy = {
  /** Pure selection facts, shared with the provider's lightweight policy artifact. */
  resolveModelProfileClasses?: (
    ctx: ProviderModelProfileClassesContext,
  ) => readonly string[] | undefined;
  /** Pure portable-default lowering before per-call overrides; never performs I/O. */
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
