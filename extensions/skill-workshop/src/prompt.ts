export const SKILL_WORKSHOP_TOOL_NAME = "skill_workshop";

export function buildSkillWorkshopPromptSection(): string[] {
  return [
    "## Skill Workshop",
    "Used a wrong/incomplete learned skill, or finished hard multi-step work this user will repeat? Use `skill_workshop` only for a proven lesson that changes a future decision or action. Prefer a patch. Codebase knowledge: repository docs/AGENTS.md.",
    "",
  ];
}
