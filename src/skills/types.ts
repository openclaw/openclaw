import type { SkillLibraryFile } from "../../packages/gateway-protocol/src/schema/skill-library.js";
import type { PluginDependencyReferences } from "../plugins/plugin-dependencies-contract.js";
import type { Skill } from "./loading/skill-contract.js";

export const SKILLS_DISCOVERY_KEY = Symbol.for("openclaw.skillsDiscovery");

export type SkillInstallSpec = {
  id?: string;
  kind: "brew" | "node" | "go" | "uv" | "download";
  label?: string;
  bins?: string[];
  os?: string[];
  formula?: string;
  package?: string;
  module?: string;
  url?: string;
  sha256?: string;
  archive?: string;
  extract?: boolean;
  stripComponents?: number;
  targetDir?: string;
};

export type OpenClawSkillMetadata = {
  always?: boolean;
  skillKey?: string;
  primaryEnv?: string;
  emoji?: string;
  homepage?: string;
  os?: string[];
  requires?: {
    bins?: string[];
    anyBins?: string[];
    env?: string[];
    config?: string[];
  };
  install?: SkillInstallSpec[];
  pluginDependencies?: PluginDependencyReferences;
};

export type SkillInvocationPolicy = {
  userInvocable: boolean;
  disableModelInvocation: boolean;
};

type SkillCommandDispatchSpec = {
  kind: "tool";
  toolName: string;
  argMode?: "raw";
};

export type SkillTelemetrySource = "bundled" | "unknown" | "workspace";

export type SkillUsagePath = {
  readPath: string;
  sourceReadPath?: string;
  sourceFilePath?: string;
  skillFile: string;
  skillName: string;
  skillSource: SkillTelemetrySource;
};

export type ExplicitSkillSelection = {
  name: string;
  path: string;
};

export type SkillCommandSpec = {
  name: string;
  displayName?: string;
  skillFile?: string;
  skillName: string;
  description: string;
  modelVisible?: boolean;
  skillSource?: SkillTelemetrySource;
  librarySlug?: string;
  descriptionLocalizations?: Record<string, string>;
  dispatch?: SkillCommandDispatchSpec;
  promptTemplate?: string;
  bundleFormat?: "claude" | "cursor";
  sourceFilePath?: string;
};

export type SkillsInstallPreferences = {
  preferBrew: boolean;
  nodeManager: "npm" | "pnpm" | "yarn" | "bun";
};

export type ParsedSkillFrontmatter = Record<string, string>;

type SkillExposure = {
  includeInRuntimeRegistry: boolean;
  includeInAvailableSkillsPrompt: boolean;
  userInvocable: boolean;
};

export type SkillEntry = {
  skill: Skill;
  frontmatter: ParsedSkillFrontmatter;
  metadata?: OpenClawSkillMetadata;
  invocation?: SkillInvocationPolicy;
  exposure?: SkillExposure;
  syncSourceDir?: string;
  syncDirName?: string;
  disableCommandDispatch?: boolean;
  librarySlug?: string;
};

export type SkillEligibilityContext = {
  nodeSkills?: {
    canExec: boolean;
    node?: string;
  };
  remote?: {
    platforms: string[];
    hasBin: (bin: string) => boolean;
    hasAnyBin: (bins: string[]) => boolean;
    note?: string;
  };
};

export const WORKSPACE_SKILLS_PROMPT_FORMAT_VERSION = 8;

export type SkillSnapshot = {
  librarySelections?: import("../../packages/gateway-protocol/src/schema/skill-library.js").SkillLibrarySelection[];
  prompt: string;
  skills: Array<{
    name: string;
    source?: Pick<Skill, "filePath" | "fileHost">;
    gatewayFilePath?: string;
    skillKey?: string;
    primaryEnv?: string;
    requiredEnv?: string[];
  }>;
  skillFilter?: string[];
  skillOverrides?: Record<string, boolean>;
  nodeSkillsEligibility?: SkillEligibilityContext["nodeSkills"];
  resolvedSkills?: Skill[];
  discoverySkills?: Skill[];
  skillRoots?: {
    agentWorkspaceDir: string;
    executionWorkspaceDir: string;
  };
  version?: number;
  promptFormatVersion?: number;
};

export type SkillResourceSourceReader = {
  readInstructions: (filePath: string, options: { signal?: AbortSignal }) => Promise<string>;
  resolveExplicitSkill: (selection: ExplicitSkillSelection) => Promise<Skill | null>;
  readSkillFiles: (
    skill: Skill,
    options: { allowMissingRoot: boolean },
  ) => Promise<SkillLibraryFile[] | null>;
};
