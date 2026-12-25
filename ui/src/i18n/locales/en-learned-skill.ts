import { en } from "./en.ts";

export const learnedSkillCopy = {
  learnedAlwaysOn: "Learned skill — archive in Workshop to hide",
};

export function registerLearnedSkillEnglish(): void {
  Object.assign(en.agents.skillsPanel, learnedSkillCopy);
}
