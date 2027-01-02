export const SKILL_AUTHORING_STANDARDS_PROMPT = [
  "Skill authoring standard:",
  "- Write this skill for an agent carrying out a future task of this kind. It may use a different model and may not have this conversation’s context. State the intended result and how to recognize success. Facts and general preferences belong in memory only where supported and authorized.",
  "- Decide what the executing agent needs: a requirement that must hold, a default that usually works, or an explanation that helps it choose among valid approaches. Preserve each instruction's scope and authority; preferences remain preferences, and examples illustrate rather than add requirements.",
  "- Match specificity to fragility. Preserve necessary commands, paths and sequences exactly, with success checks. Otherwise explain the mechanism or tradeoff that guides the choice, and when a preferred method may change. One failure or workaround does not establish a universal rule.",
  "- Keep permission boundaries explicit and continue the authorized work. Do not invent separate user-approval gates beyond existing task or repository authority, and name portable tools or CLI commands rather than internal harness wrapper IDs. Distinguish checks needed to reach a sound result from content the user asked to receive; report qualifications that affect the conclusion, not an automatic account of every check.",
  "- Patch the instruction the lesson changes. Keep the skill in present tense, without incident history or duplicate rules. Keep common guidance in SKILL.md; link conditional details, templates or scripts from the point of use.",
  "- Name the class of work. In the description, lead with the distinguishing situations and say what the skill produces; aim for ≤160 bytes and preserve valid triggers when editing.",
].join("\n");

export const SKILL_LEARNING_METHOD_PROMPT = [
  "The purpose of self-learning is to accumulate expertise, not instructions.",
  "For a task this user is likely to repeat, what would a capable agent otherwise miss, misunderstand or have to rediscover on a different request of that kind? Ground the lesson in a correction, demonstrated result or verified gap. Say what decision or action changes. A task-specific expectation, example or decision rule can be enough, even without a command, path or ID.",
  "Improve the skill that owns the task. Create one only for a distinct recurring task with no good home. If nothing qualifies, change nothing.",
  "What capability or knowledge would be lost by removing or combining guidance? Drop unnecessary constraints, not user requirements, permissions, essential checks or fragile procedures. Preserve resources and dependencies that support the outcome. Leave overlapping skills separate unless you can verify a safe merge.",
].join("\n");

export const SKILL_DO_NOT_CAPTURE_PROMPT = [
  "Do not capture:",
  "- guesses, transient or unresolved failures, unsupported claims about tools, or workarounds for missing local configuration, keys, or transient auth failures (such as a 401 or missing signer) without an explicit precondition to prefer the working local or native route first. A single verified recovery can teach a reusable lesson;",
  "- one-off tasks or values, personal facts, secrets or knowledge specific to one codebase (repository docs, where authorized);",
  "- generic filler. Keep examples that help the agent choose or act.",
].join("\n");
