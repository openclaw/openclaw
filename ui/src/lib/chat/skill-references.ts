import { findMarkdownCodeRegions } from "../../../../packages/markdown-core/src/markdown-code-regions.js";
import { findSkillCommand } from "../../../../src/shared/skill-command-lookup.js";
import {
  getSkillDisplayName,
  resolveSkillReference,
  SLASH_COMMANDS,
  type SlashCommandDef,
} from "./commands.ts";
import {
  GENERIC_SKILL_COMMAND,
  SKILL_REFERENCE_TOKEN,
  isEscapedReference,
} from "./skill-reference-token.ts";

export { subscribeSlashCommands } from "./commands.ts";

const lowerCase = /[a-z]/u;

export type ComposerSkillReference = {
  start: number;
  end: number;
  name: string;
  label: string;
  invocation?: number;
};

export function readLeadingSkillCommand(
  value: string,
  commands: readonly SlashCommandDef[],
): ComposerSkillReference | undefined {
  const head = /^\s*\/([^\s/:]+)(?=[\s:]|$)/u.exec(value);
  if (!head) {
    return undefined;
  }
  const token = head[1]!.toLowerCase();
  const invocation = head[0].length - head[1]!.length - 1;
  const argument = token === "skill" ? GENERIC_SKILL_COMMAND.exec(value.slice(invocation)) : null;
  const command =
    token === "skill"
      ? argument &&
        findSkillCommand(
          commands.filter((item) => item.source === "skill"),
          argument[1]!,
        )
      : commands.find((item) => item.source === "skill" && item.name.toLowerCase() === token);
  if (!command) {
    return undefined;
  }
  const end = argument ? invocation + argument[0].length : head[0].length;
  const start = argument ? end - argument[1]!.length : invocation;
  return { start, end, invocation, name: command.name, label: getSkillDisplayName(command) };
}

export function readComposerSkillReferences(
  value: string,
  editingAt?: number,
  commands: readonly SlashCommandDef[] = SLASH_COMMANDS,
): ComposerSkillReference[] {
  if (value.trimStart().startsWith("/")) {
    const reference = readLeadingSkillCommand(value, commands);
    if (
      !reference ||
      (editingAt !== undefined && reference.start < editingAt && editingAt <= reference.end)
    ) {
      return [];
    }
    return findMarkdownCodeRegions(value).some(
      ({ start, end }) => start <= reference.start && reference.start < end,
    )
      ? []
      : [reference];
  }
  if (!value.includes("$")) {
    return [];
  }
  const references: ComposerSkillReference[] = [];
  for (const match of value.matchAll(SKILL_REFERENCE_TOKEN)) {
    const name = match[1]!.replace(/:+$/gu, "");
    const start = match.index;
    const end = start + name.length + 1;
    if (
      !lowerCase.test(name) ||
      isEscapedReference(value, start) ||
      (editingAt !== undefined && start < editingAt && editingAt <= end)
    ) {
      continue;
    }
    const command = resolveSkillReference(name, commands);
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
        ({ start, end, label, invocation }) =>
          [markdown.slice(invocation ?? start, end), label] as const,
      )
    : undefined;
}
