import { resolveSkillReadPath } from "../workspace-skill-read-path.js";
import { decodeSkillXml, escapeSkillXml, type Skill } from "./skill-contract.js";

const SKILL_NAME_PATTERN = /^[ ]{4}<name>(.*)<\/name>$/mu;
const SKILL_LOCATION_PATTERN = /^[ ]{4}<location>(.*)<\/location>$/mu;
const SKILL_BLOCK_PATTERN = /\n[ ]{2}<skill>\n[\s\S]*?\n[ ]{2}<\/skill>/g;

function readSkillField(block: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(block)?.[1];
  return match === undefined ? undefined : decodeSkillXml(match);
}

/** Read identities from the canonical rendered catalog, excluding informational notes. */
export function parseSkillsPromptCatalog(prompt: string): { name: string; location: string }[] {
  const result: { name: string; location: string }[] = [];
  mapSkillsPromptCatalog(
    prompt,
    (name, location) => void (location && result.push({ name, location })),
  );
  return result;
}

/**
 * Project the producer's bounded catalog: drop a whole entry (`null`), keep it (`undefined`) or
 * move its location. `rewriteText` covers all other text. The block's tags sit on their own
 * lines (a full system prompt also names the tag inline); `undefined`: not exactly one block.
 */
export function mapSkillsPromptCatalog(
  prompt: string,
  mapEntry: (name: string, location: string) => { location: string } | null | undefined,
  rewriteText = (text: string) => text,
): string | undefined {
  const [open, close] = ["<available_skills>\n", "\n</available_skills>"];
  const opening = prompt.indexOf(open);
  const start = opening + open.length - 1;
  const end = prompt.indexOf(close, start);
  if (opening < 0 || end < 0 || prompt.includes(open, start) || prompt.includes(close, end + 1)) {
    return opening < 0 && !prompt.includes(close) ? rewriteText(prompt) : undefined;
  }
  let cursor = start;
  let mapped = rewriteText(prompt.slice(0, start));
  for (const { 0: block, index } of prompt.slice(start, end).matchAll(SKILL_BLOCK_PATTERN)) {
    const name = readSkillField(block, SKILL_NAME_PATTERN);
    if (prompt.slice(cursor, start + index).trim() || !name) {
      return undefined;
    }
    const target = mapEntry(name, readSkillField(block, SKILL_LOCATION_PATTERN) ?? "");
    const moved = target && `    <location>${escapeSkillXml(target.location)}</location>`;
    const entry = (moved ? block.replace(SKILL_LOCATION_PATTERN, () => moved) : block)
      .split("\n")
      .map((line) => (SKILL_LOCATION_PATTERN.test(line) ? line : rewriteText(line)))
      .join("\n");
    mapped += prompt.slice(cursor, start + index) + (target === null ? "" : entry);
    cursor = start + index + block.length;
  }
  return prompt.slice(cursor, end).trim() ? undefined : mapped + rewriteText(prompt.slice(cursor));
}

/** A session's catalog where `skills` are delivered: their entries move, node skills stay. */
export function projectSkillsPromptCatalog(prompt: string, skills: readonly Skill[]): string {
  const projected = mapSkillsPromptCatalog(prompt, (name) => {
    const skill = skills.find((candidate) => candidate.name === name);
    return !skill
      ? null
      : skill.filePath.startsWith("node://")
        ? undefined
        : { location: resolveSkillReadPath(skill) };
  });
  if (projected === undefined) {
    throw new Error("This session's skills catalog is unreadable. Start a new session.");
  }
  return projected;
}
