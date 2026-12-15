import type { WorkspaceSkillStatusFacts } from "../discovery/status.types.js";
import type { SkillEntry } from "../types.js";
import type { PluginSkillRoot } from "./plugin-skill-root.js";

export type ResolvedSkillDiscoveryLimits = {
  maxCandidatesPerRoot: number;
  maxSkillsLoadedPerSource: number;
  maxSkillFileBytes: number;
};

export type SkillDiscoveryLimit = {
  source: string;
  dir: string;
  maxSkillsLoadedPerSource: number;
};

export type WorkspaceSkillSources = {
  entries: Array<SkillEntry & { sourceOrder?: number }>;
  executionEntries: SkillEntry[];
  runtime: { platform: string; bins: string[] };
  status?: WorkspaceSkillStatusFacts;
  discoveryLimits?: SkillDiscoveryLimit[];
};

export type WorkspaceSkillSourceRequest = {
  sourcePlan: WorkspaceSkillSourcePlan;
  bundledSkillName?: string;
  executionWorkspaceDir?: string;
  limits: ResolvedSkillDiscoveryLimits;
  additionalBins: string[];
  status?: { skillCardKey?: string };
};

export type WorkspaceSkillSource = {
  dir: string;
  source: string;
  worktree?: boolean;
  tier: "extra" | "bundled" | "workshop" | "managed" | "personal" | "workspace";
  rejectHardlinks?: boolean;
  order?: number;
};

export type WorkspaceSkillSourcePlan = {
  workspaceDir: string;
  allowSymlinkTargets?: string[];
  roots: WorkspaceSkillSource[];
  pluginSkillsDir?: string;
  pluginSkillRoots: PluginSkillRoot[];
  managedSkillsDir: string;
  bundledSkillsDir?: string;
  stateDir?: string;
  userHomeDir?: string;
};
