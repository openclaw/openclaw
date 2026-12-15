import type { RequirementConfigCheck, Requirements } from "../../shared/requirements.js";
import type { ClawHubSkillStatusLink, LocalSkillCardStatus } from "../lifecycle/workspace-types.js";
import type { SkillDiscoveryLimit } from "../loading/workspace-skill-sources.types.js";
import type { SkillInstallSpec } from "../types.js";

export type SkillInstallOption = {
  id: string;
  kind: SkillInstallSpec["kind"];
  label: string;
  bins: string[];
};

export type SkillStatusEntry = {
  name: string;
  description: string;
  source: string;
  bundled: boolean;
  filePath: string;
  baseDir: string;
  skillKey: string;
  primaryEnv?: string;
  emoji?: string;
  homepage?: string;
  always: boolean;
  disabled: boolean;
  blockedByAllowlist: boolean;
  blockedByAgentFilter: boolean;
  eligible: boolean;
  platformIncompatible: boolean;
  modelVisible: boolean;
  userInvocable: boolean;
  commandVisible: boolean;
  requirements: Requirements;
  missing: Requirements;
  configChecks: RequirementConfigCheck[];
  install: SkillInstallOption[];
  clawhub?: ClawHubSkillStatusLink;
  skillCard?: LocalSkillCardStatus;
  missingFiles?: { count: number; first: { target: string; line: number } };
};

export type SkillStatusReport = {
  workspaceDir: string;
  managedSkillsDir: string;
  agentId?: string;
  agentSkillFilter?: string[];
  skills: SkillStatusEntry[];
  discoveryLimits?: SkillDiscoveryLimit[];
};

export type WorkspaceSkillStatusFacts = {
  workspaceDir: string;
  managedSkillsDir: string;
  files: Array<{
    name: string;
    filePath: string;
    clawhub?: ClawHubSkillStatusLink;
    skillCard?: LocalSkillCardStatus & { content?: string };
    missingFiles?: SkillStatusEntry["missingFiles"];
  }>;
};
