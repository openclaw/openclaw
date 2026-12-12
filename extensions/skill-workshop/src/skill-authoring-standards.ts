// Shared authoring text for every Workshop writer: the tool description, reviews, and /learn.
export const SKILL_AUTHORING_STANDARDS_PROMPT = [
  "Skill authoring standard:",
  "- Write this skill for an agent carrying out a future task of this kind. It may use a different model and may not have this conversation’s context. State the intended result and how to recognize success. Ordinary facts and preferences belong in memory only where supported and authorized.",
  "- Decide what the executing agent needs: a requirement that must hold, a default that usually works, or an explanation that helps it choose among valid approaches. Preserve each instruction's scope and authority; preferences remain preferences, and examples illustrate rather than add requirements.",
  "- Match specificity to fragility. Preserve necessary commands, paths and sequences exactly, with success checks. Otherwise explain the mechanism or tradeoff that guides the choice, and when a preferred method may change. One failure or workaround does not establish a universal rule.",
  "- Keep permission boundaries explicit and continue the authorized work. Distinguish checks needed to reach a sound result from content the user asked to receive; report qualifications that affect the conclusion, not an automatic account of every check.",
  "- Patch the instruction the lesson changes. Keep the skill in present tense, without incident history or duplicate rules. Keep common guidance in SKILL.md; link conditional details, templates or scripts from the point of use.",
  "- Name the class of work. In the description, lead with the distinguishing situations and say what the skill produces; aim for ≤160 bytes and preserve valid triggers when editing.",
].join("\n");

/** What counts as a skill lesson and how it lands; shared by background review and /learn. */
export const SKILL_LEARNING_METHOD_PROMPT = [
  "For a task this user is likely to repeat, what would a capable agent otherwise miss, misunderstand or have to rediscover on a different request of that kind? Keep only lessons grounded in a correction, a demonstrated result or a verified gap in existing guidance. Say what decision or action changes. A mechanism, task-specific expectation, script or example can be the whole lesson; don't replay the incident.",
  "Improve the skill that owns the task. Create one only for a distinct recurring task with no good home. If nothing qualifies, change nothing.",
  "When revising an instruction, ask what would be lost without it. Replace or remove clearly stale, redundant or ritual steps. Preserve unique know-how, useful examples, user requirements, fragile commands, necessary checks, approval boundaries, linked resources and dependencies. Size, name, specialized use or assumed competence alone don't show obsolescence. Don't merge or archive on topic overlap; leave skills separate unless you can verify nothing is lost or broken.",
].join("\n");

export const SKILL_DO_NOT_CAPTURE_PROMPT = [
  "Do not capture:",
  "- transient or unresolved failures, guesses or unsupported claims that a tool doesn't work. Keep a recurring failure condition with its verified recovery;",
  "- one-off tasks or values, personal facts, secrets or knowledge specific to one codebase (repository docs, where authorized);",
  "- generic reminders or reference dumps. A concrete decision rule can stand alone without commands, paths or IDs.",
].join("\n");
