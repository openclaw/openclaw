import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { SourceInfo } from "../../agents/sessions/source-info.js";
import { decodeXml, escapeXml } from "../../shared/xml.js";
import { resolveSkillReadPath } from "../workspace-skill-read-path.js";

export type SkillResourceRootIdentity = { realPath: string; dev: string; ino: string };

export interface Skill {
  name: string;
  displayName?: string;
  description: string;
  locationNote?: string;
  readContent?: string;
  contentHash?: string;
  resourceRootIdentity?: SkillResourceRootIdentity | { error: string };
  resourceScope?: "file";
  filePath: string;
  baseDir: string;
  discoveryRoot?: { path: string; worktree: boolean };
  fileHost?: "gateway" | "workspace";
  /** @deprecated Ignored; retained for API compatibility until the next Plugin SDK major. */
  promptVersion?: string;
  sourceInfo: SourceInfo;
  disableModelInvocation: boolean;
  source: string;
}

export { createSyntheticSourceInfo } from "../../agents/sessions/source-info.js";

export function escapeSkillXml(str: string): string {
  return escapeXml(str);
}

export function decodeSkillXml(value: string): string {
  return decodeXml(value);
}

export const COMPACT_DESCRIPTION_MAX_CHARS = 220;

function truncateSkillDescription(description: string, maxChars: number): string {
  const normalized = description.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  if (maxChars <= 3) {
    return truncateUtf16Safe(normalized, maxChars);
  }
  return `${truncateUtf16Safe(normalized, maxChars - 3).trimEnd()}...`;
}

export function compactSkillsPromptForContext(prompt: string, contextTokenBudget?: number): string {
  if (!contextTokenBudget || !Number.isFinite(contextTokenBudget) || contextTokenBudget <= 0) {
    return prompt;
  }
  const targetChars = Math.floor(contextTokenBudget / 5);
  if (prompt.length <= targetChars) {
    return prompt;
  }
  const start = prompt.indexOf("<available_skills>");
  const end = prompt.indexOf("</available_skills>", start);
  if (start < 0 || end < start) {
    return prompt;
  }
  const catalog = prompt.slice(start, end);
  const render = (maxChars: number) =>
    prompt.slice(0, start) +
    catalog.replace(
      /<description>([\s\S]*?)<\/description>/gu,
      (_match, description: string) =>
        `<description>${escapeXml(truncateSkillDescription(decodeXml(description), maxChars))}</description>`,
    ) +
    prompt.slice(end);
  let lo = 64;
  let hi = COMPACT_DESCRIPTION_MAX_CHARS;
  let result = render(lo);
  if (result.length <= targetChars) {
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const candidate = render(mid);
      if (candidate.length <= targetChars) {
        result = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
  }
  return result.length < prompt.length ? result : prompt;
}

function formatSkillCatalog(
  skills: Skill[],
  loadingInstructions: string,
  descriptionForSkill: (skill: Skill) => string | undefined,
): string {
  if (skills.length === 0) {
    return "";
  }
  const lines = [
    "\n\nThe following skills provide specialized instructions for specific tasks.",
    loadingInstructions,
    "When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
    "",
    "<available_skills>",
  ];
  for (const skill of skills) {
    lines.push("  <skill>");
    lines.push(`    <name>${escapeXml(skill.name)}</name>`);
    const description = descriptionForSkill(skill);
    if (description !== undefined) {
      lines.push(`    <description>${escapeXml(description)}</description>`);
    }
    lines.push(`    <location>${escapeXml(resolveSkillReadPath(skill))}</location>`);
    if (skill.locationNote) {
      lines.push(`    <location_note>${escapeXml(skill.locationNote)}</location_note>`);
    }
    lines.push("  </skill>");
  }
  lines.push("</available_skills>");
  return lines.join("\n");
}

export function formatSkillsForPromptCore(skills: Skill[]): string {
  return formatSkillCatalog(
    skills,
    "Read a skill's file at its listed location when the task matches its description.",
    (skill) => skill.description,
  );
}

export function formatSkillsCompactForPrompt(
  skills: Skill[],
  opts?: { descriptionMaxChars?: number },
): string {
  if (skills.length === 0) {
    return "";
  }
  const descriptionMaxChars = Math.max(
    0,
    Math.floor(opts?.descriptionMaxChars ?? COMPACT_DESCRIPTION_MAX_CHARS),
  );
  return formatSkillCatalog(
    skills,
    descriptionMaxChars > 0
      ? "Read a skill's file at its listed location when the task matches its name or description."
      : "Read a skill's file at its listed location when the task matches its name.",
    (skill) =>
      descriptionMaxChars > 0
        ? truncateSkillDescription(skill.description, descriptionMaxChars) || undefined
        : undefined,
  );
}
