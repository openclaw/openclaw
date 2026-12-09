// Shared authoring text for every Workshop writer: the tool description, reviews, and /learn.
export const SKILL_AUTHORING_STANDARDS_PROMPT = [
  "Skill authoring standard:",
  "- Write this skill for an agent carrying out a future task of this kind. It may use a different model and may not have this conversation’s context. State the intended result and how to recognize success. Keep facts without a reusable method in memory.",
  "- Decide what the executing agent needs: a requirement that must hold, a default that usually works, or an explanation that helps it choose among valid approaches. Preserve each instruction's scope and authority; preferences remain preferences, and examples illustrate rather than add requirements.",
  "- Match specificity to fragility. Preserve necessary commands, paths and sequences exactly, with success checks. Otherwise explain the mechanism or tradeoff that guides the choice, and when a preferred method may change. One failure or workaround does not establish a universal rule.",
  "- Keep permission boundaries explicit and continue the authorized work. Distinguish checks needed to reach a sound result from content the user asked to receive; report qualifications that affect the conclusion, not an automatic account of every check.",
  "- Patch the instruction the lesson changes. Keep the skill in present tense, without incident history or duplicate rules. Keep common guidance in SKILL.md; link conditional details, templates or scripts from the point of use.",
  "- Name the class of work. In the description, lead with the distinguishing situations and say what the skill produces; aim for ≤160 bytes and preserve valid triggers when editing.",
].join("\n");

/** What counts as a skill lesson and how it lands; shared by background review and /learn. */
export const SKILL_LEARNING_METHOD_PROMPT = [
  "Change a skill only for a repeatable procedure: a class of task this user will ask for again, where the next run on a different request of that class would go wrong or redo work without the change. Evidence: the user corrected the method; a non-obvious method worked after trial and error; a skill you used had a wrong, missing, or outdated step. Facts true of only one request (one product, order, menu, date, place, or booking) stay out of skills.",
  "Each skill covers one class of task: sharpen the step a lesson changes in the skill for its class, or create one focused skill when no skill covers that class. Give an unrelated class its own skill rather than a new branch in an existing one. When two listed skills cover the same class, merge them: patch the survivor, then archive the other with absorbed_into. Every change must alter what the agent does next time; keep the skill short by replacing stale lines rather than appending.",
].join("\n");

export const SKILL_DO_NOT_CAPTURE_PROMPT = [
  "Do not capture:",
  "- environment-specific or transient failures (missing binaries, unset credentials, flaky network); capture the fix only when it is durable;",
  '- negative claims about tools or features ("X does not work"); they harden into refusals after the cause is fixed;',
  "- unresolved failures or guesses: only a method that visibly worked;",
  "- knowledge about one codebase (its conventions, build and test commands, architecture, bug fixes): it belongs in that repository's docs or AGENTS.md, where every agent working there reads it;",
  "- one-off tasks, personal facts, secrets, or generic advice without concrete commands, paths, or ids.",
].join("\n");
