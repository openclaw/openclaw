import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

const ANSWER = {
  type: "object",
  properties: {
    worth: { type: "boolean" },
    reason: { type: "string" },
    recipe: { type: "string" },
  },
  required: ["worth", "reason"],
  additionalProperties: false,
};

type Skill = { name: string; content: string };
type Tool = { id: string; description: string };

const prompt = (source: string, skills: readonly Skill[], tools: readonly Tool[]) =>
  [
    "Knowledge can add a scribe: a scheduled run that reads a source and saves the decisions, commitments, project news and facts about people and projects worth remembering. The run can only open the skills below with skills_read and the files inside those skill folders, call the tools the server marks as read-only below, and save facts with evidence in Knowledge. Do not propose opening other files, running commands, calling other tools, or modifying the source.",
    "",
    `Decide whether such a run could read content from ${JSON.stringify(source)} that is worth remembering. Answer no when the skills only change how the agent works (writing style, formatting, coding help, tool or provider setup), or when what they describe can only be reached with tools the run doesn't have.`,
    "",
    "Answer with:",
    "- worth: true or false.",
    "- reason: one plain sentence for the person setting it up, under 200 characters: say what the scribe reads and saves, or why there is nothing to learn. No file paths, IDs or tool names.",
    "- recipe: only when worth is true. Instructions for each run, under 1500 characters: which files inside which skill's folder to read (paths relative to that folder) or which tools to call, what is worth saving, and what to skip. Don't repeat the limits above.",
    "",
    ...skills.map(
      (skill) => `<skill name=${JSON.stringify(skill.name)}>\n${skill.content}\n</skill>`,
    ),
    ...tools.map((tool) => `<tool name=${JSON.stringify(tool.id)}>\n${tool.description}\n</tool>`),
  ].join("\n");

export async function assessSource(
  llm: OpenClawPluginApi["runtime"]["llm"],
  agentId: string,
  source: string,
  skills: readonly Skill[],
  tools: readonly Tool[],
) {
  const result = await llm.complete({
    agentId,
    purpose: "knowledge.scribe-assess",
    systemPrompt: "Answer only with the one JSON value the schema describes.",
    messages: [{ role: "user", content: prompt(source, skills, tools) }],
    outputSchema: ANSWER,
    execution: { mode: "isolated-agent-runtime", timeoutMs: 180_000 },
  });
  const json = result.stopReason === "error" ? undefined : /\{[\s\S]*\}/.exec(result.text)?.[0];
  let answer: unknown;
  try {
    answer = json && JSON.parse(json);
  } catch {
    answer = undefined;
  }
  if (
    !isRecord(answer) ||
    typeof answer.worth !== "boolean" ||
    typeof answer.reason !== "string" ||
    !answer.reason.trim() ||
    (answer.worth && (typeof answer.recipe !== "string" || !answer.recipe.trim()))
  ) {
    throw new Error("Knowledge couldn't tell what this source holds. Try again.");
  }
  return {
    worth: answer.worth,
    reason: answer.reason.trim().slice(0, 600),
    ...(answer.worth && { recipe: String(answer.recipe).trim().slice(0, 4000) }),
  };
}
