import { findMarkdownCodeRegions } from "../../../../packages/markdown-core/src/markdown-code-regions.js";
import { getSkillDisplayName, SLASH_COMMANDS, type SlashCommandDef } from "./commands.ts";
import { SKILL_REFERENCE_TOKEN } from "./skill-reference-token.ts";

export { subscribeSlashCommands } from "./commands.ts";

const lowerCase = /[a-z]/u;

export type ComposerSkillReference = { start: number; end: number; name: string; label: string };

export function readComposerSkillReferences(
  value: string,
  editingAt?: number,
  commands: readonly SlashCommandDef[] = SLASH_COMMANDS,
): ComposerSkillReference[] {
  if (!value.includes("$") || value.trimStart().startsWith("/")) {
    return [];
  }
  const references: ComposerSkillReference[] = [];
  for (const match of value.matchAll(SKILL_REFERENCE_TOKEN)) {
    const name = match[1]!.replace(/:+$/gu, "");
    const start = match.index;
    const end = start + name.length + 1;
    if (
      !lowerCase.test(name) ||
      (editingAt !== undefined && start < editingAt && editingAt <= end)
    ) {
      continue;
    }
    let escapes = 0;
    for (let at = start - 1; at >= 0 && value[at] === "\\"; at--) {
      escapes++;
    }
    if (escapes % 2) {
      continue;
    }
    const lookup = name.toLowerCase().replaceAll("_", "-");
    const command =
      commands.find(
        (item) => item.source === "skill" && item.skillReferenceable === true && item.name === name,
      ) ??
      commands.find(
        (item) =>
          item.source === "skill" &&
          item.skillReferenceable === true &&
          item.name.replaceAll("_", "-") === lookup,
      );
    if (command) {
      references.push({ start, end, name: command.name, label: getSkillDisplayName(command) });
    }
  }
  if (!references.length) {
    return references;
  }
  const code = findMarkdownCodeRegions(value);
  return references.filter(
    ({ start }) => !code.some((region) => region.start <= start && start < region.end),
  );
}

export function transcriptSkillReferences(
  markdown: string | null,
  commands?: readonly SlashCommandDef[],
) {
  return markdown && commands?.length
    ? readComposerSkillReferences(markdown, undefined, commands).map(
        ({ start, end, label }) => [markdown.slice(start, end), label] as const,
      )
    : undefined;
}
