import type { Skill } from "../../skills/loading/skill-contract.js";

export type SessionSkillPromptRef = {
  version: 1;
  algorithm: "sha256";
  hash: string;
  bytes: number;
};

export type SessionSkillSnapshot = {
  librarySelections?: import("../../../packages/gateway-protocol/src/schema/skill-library.js").SkillLibrarySelection[];
  prompt: string;
  promptRef?: SessionSkillPromptRef;
  skills: Array<{ name: string; primaryEnv?: string; requiredEnv?: string[] }>;
  skillFilter?: string[];
  nodeSkillsEligibility?: { canExec: boolean; node?: string };
  resolvedSkills?: Skill[];
  discoverySkills?: Skill[];
  version?: number;
};
