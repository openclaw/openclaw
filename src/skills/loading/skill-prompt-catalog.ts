import { resolveSkillReadPath } from "../workspace-skill-read-path.js";
import { decodeSkillXml, escapeSkillXml, type Skill } from "./skill-contract.js";

const SKILL_NAME_PATTERN = /^[ ]{4}<name>(.*)<\/name>$/mu;
const SKILL_LOCATION_PATTERN = /^[ ]{4}<location>(.*)<\/location>$/mu;

function readSkillField(block: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(block)?.[1];
  return match === undefined ? undefined : decodeSkillXml(match);
}

/** Read identities from the canonical rendered catalog, excluding informational notes. */
export function parseSkillsPromptCatalog(prompt: string): { name: string; location: string }[] {
  const catalog = /<available_skills>\n([\s\S]*?)\n<\/available_skills>/u.exec(prompt)?.[1];
  if (!catalog) {
    return [];
  }
  const result: { name: string; location: string }[] = [];
  for (const match of catalog.matchAll(/^[ ]{2}<skill>\n([\s\S]*?)\n[ ]{2}<\/skill>$/gmu)) {
    const block = match[1] ?? "";
    const name = readSkillField(block, SKILL_NAME_PATTERN);
    const location = readSkillField(block, SKILL_LOCATION_PATTERN);
    if (name && location) {
      result.push({ name, location });
    }
  }
  return result;
}

/** Project the producer's bounded catalog onto the skills delivered to the paired node. */
export function projectSkillsPromptCatalog(prompt: string, skills: readonly Skill[]): string {
  const open = "\n<available_skills>\n";
  const close = "\n</available_skills>\n";
  const padded = `\n${prompt}\n`;
  const opening = padded.indexOf(open);
  const closing = padded.indexOf(close, opening);
  if (opening < 0 && !padded.includes(close)) {
    return prompt;
  }
  const unreadable = "This session's skills catalog is unreadable. Start a new session.";
  if (
    opening < 0 ||
    closing < 0 ||
    padded.includes(open, opening + 1) ||
    padded.includes(close, closing + 1)
  ) {
    throw new Error(unreadable);
  }
  const start = opening + open.length - 2;
  const end = closing - 1;
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  let cursor = start;
  let projected = prompt.slice(0, start);
  for (const { 0: block, index } of prompt
    .slice(start, end)
    .matchAll(/\n[ ]{2}<skill>\n[\s\S]*?\n[ ]{2}<\/skill>/g)) {
    const name = readSkillField(block, SKILL_NAME_PATTERN);
    const whitespace = prompt.slice(cursor, start + index);
    if (whitespace.trim() || !name) {
      throw new Error(unreadable);
    }
    projected += whitespace;
    const skill = byName.get(name);
    if (skill) {
      projected += skill.filePath.startsWith("node://")
        ? block
        : block.replace(
            SKILL_LOCATION_PATTERN,
            () => `    <location>${escapeSkillXml(resolveSkillReadPath(skill))}</location>`,
          );
    }
    cursor = start + index + block.length;
  }
  if (prompt.slice(cursor, end).trim()) {
    throw new Error(unreadable);
  }
  return projected + prompt.slice(cursor);
}
