import type {
  AgentProfileV2Context,
  AgentProfileV2Origin,
  AgentProfileV2Resolved,
  AgentProfileV2Task,
  ResolvedAgentProfileV2Common,
} from "agentprofiles";

export type ModelProfileContext<Task extends AgentProfileV2Task = AgentProfileV2Task> =
  AgentProfileV2Context & Readonly<{ runtime: string; task: Task }>;

export type NonChatOrMixedContext<Task extends AgentProfileV2Task> = ModelProfileContext<Task> &
  ([Task] extends ["chat"] ? never : unknown);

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

type ResolvedBehaviors = NonNullable<ResolvedAgentProfileV2Common["behavior"]>;
type TaskBehaviors = ResolvedBehaviors & { "speech-synthesis": ResolvedBehaviors["synthesis"] };

export type PreparedTaskModelProfile<Task extends AgentProfileV2Task> = Task extends "chat"
  ? PreparedModelProfile
  : Pick<
      AgentProfileV2Resolved,
      "profileId" | "context" | "selection" | "ancestry" | "origins" | "diagnostics"
    > &
      Readonly<{ task: Task; behavior: TaskBehaviors[Task] }>;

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
