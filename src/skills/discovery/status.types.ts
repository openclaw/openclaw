import type { RequirementConfigCheck, Requirements } from "../../shared/requirements.js";
import type { ClawHubSkillStatusLink, LocalSkillCardStatus } from "../lifecycle/workspace-types.js";
import type { SkillInstallSpec } from "../types.js";

export type SkillInstallOption = {
  id: string;
  kind: SkillInstallSpec["kind"];
  label: string;
  bins: string[];
};

export type SkillStatusEntry = {
  fileHost?: "gateway" | "workspace";
  pluginId?: string;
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
  /**
   * True when the skill declares an OS requirement that does not include the
   * current platform (e.g. a macOS-only skill on Linux/Windows). Such skills are
   * inapplicable by design rather than broken installs, so callers can surface
   * them separately from genuine "missing requirements".
   */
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
  /** The skill file mentions files that are not there; `openclaw skills lint` lists them. */
  missingFiles?: { count: number; first: { target: string; line: number } };
};

export type SkillStatusReport = {
  clawhubInventoryComplete?: boolean;
  workspaceDir: string;
  managedSkillsDir: string;
  agentId?: string;
  agentSkillFilter?: string[];
  skills: SkillStatusEntry[];
};

/** Filesystem facts, separate from Gateway policy and execution-host requirements. */
export type WorkspaceSkillStatusFacts = {
  clawhubInventoryComplete?: boolean;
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
