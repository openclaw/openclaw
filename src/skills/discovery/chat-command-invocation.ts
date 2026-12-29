import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
} from "@openclaw/normalization-core/string-coerce";
import { findCodeRegions, isInsideCode } from "../../shared/text/code-ranges.js";
import { splitPromptArgs } from "../../utils/shell-argv.js";
import type { ExplicitSkillSelection, SkillCommandSpec } from "../types.js";
import { resolveSkillReadPath } from "../workspace-skill-read-path.js";
import {
  recordExplicitSkillSelectionFileHost,
  resolveExplicitSkillSelectionFileHost,
  resolveSkillCommandFileHost,
  skillCommandTargetKey,
} from "./skill-command-provenance.js";

const MAX_EXPLICIT_SKILL_REFERENCES = 8;
const MAX_EXPLICIT_SKILL_REFERENCE_CHARS = 512;
const MAX_EXPLICIT_SKILL_INSTRUCTION_CHARS = 1_000;

export function skillCommandsToExplicitSelections(
  skills: readonly SkillCommandSpec[],
): ExplicitSkillSelection[] {
  return skills.flatMap((skill) => {
    if (!skill.skillFile) {
      return [];
    }
    const fileHost = resolveSkillCommandFileHost(skill);
    const selection = { name: skill.name, path: skill.skillFile };
    return [fileHost ? recordExplicitSkillSelectionFileHost(selection, fileHost) : selection];
  });
}

export function mergeExplicitSkillSelections(
  ...groups: ReadonlyArray<readonly ExplicitSkillSelection[] | undefined>
): ExplicitSkillSelection[] | undefined {
  const merged = new Map<string, ExplicitSkillSelection>();
  for (const selection of groups.flatMap((group) => group ?? [])) {
    merged.set(
      `${selection.name}\0${selection.path}\0${resolveExplicitSkillSelectionFileHost(selection) ?? ""}`,
      selection,
    );
  }
  return merged.size > 0 ? [...merged.values()] : undefined;
}

function normalizeSkillCommandLookup(value: string): string {
  return normalizeLowercaseStringOrEmpty(value).replace(/[\s_]+/g, "-");
}

function findSkillCommand(
  skillCommands: SkillCommandSpec[],
  rawName: string,
): SkillCommandSpec | undefined {
  const normalized = normalizeSkillCommandLookup(rawName);
  if (!normalized) {
    return undefined;
  }
  const literal = normalizeLowercaseStringOrEmpty(rawName);
  const exact = skillCommands.find(
    (entry) =>
      normalizeLowercaseStringOrEmpty(entry.name) === literal ||
      normalizeLowercaseStringOrEmpty(entry.skillName) === literal,
  );
  if (exact) {
    return exact;
  }
  const folded = skillCommands.find(
    (entry) =>
      normalizeSkillCommandLookup(entry.name) === normalized ||
      normalizeSkillCommandLookup(entry.skillName) === normalized,
  );
  if (folded) {
    return folded;
  }
  const slugMatches = skillCommands.filter(
    (entry) =>
      entry.librarySlug !== undefined &&
      normalizeSkillCommandLookup(entry.librarySlug) === normalized,
  );
  return slugMatches.length === 1 ? slugMatches[0] : undefined;
}

function isEscapedReference(text: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === "\\"; cursor -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function* skillReferenceNames(
  text: string,
  markdownCodeLiteral: boolean,
): IterableIterator<string> {
  const codeRanges = markdownCodeLiteral
    ? findCodeRegions(text, { includeImageDescriptionCode: true, includeLinkResourceRegions: true })
    : [];
  const inCode = (index: number) => isInsideCode(index, codeRanges);
  for (const match of text.matchAll(/\$([-a-zA-Z0-9_:]+)/gu)) {
    const name = match[1]?.replace(/:+$/gu, "");
    const index = match.index;
    if (
      name &&
      index !== undefined &&
      !inCode(index) &&
      !isEscapedReference(text, index) &&
      /[a-z]/u.test(name)
    ) {
      yield name;
    }
  }
}

export function hasSkillReferenceCandidate(
  text: string,
  options?: { markdownCodeLiteral?: boolean },
): boolean {
  return !skillReferenceNames(text, options?.markdownCodeLiteral === true).next().done;
}

export function hasLeadingSlashInvocation(
  text: string,
  options?: { markdownCodeLiteral?: boolean },
): boolean {
  const index = text.search(/\S/u);
  if (index < 0 || text[index] !== "/") {
    return false;
  }
  if (options?.markdownCodeLiteral !== true) {
    return true;
  }
  const codeRanges = findCodeRegions(text, {
    includeImageDescriptionCode: true,
    includeLinkResourceRegions: true,
  });
  if (isInsideCode(index, codeRanges)) {
    return false;
  }
  const skillCommand = /^\/skill(?=\s|$)/iu.exec(text.slice(index));
  if (!skillCommand) {
    return true;
  }
  const nameOffset = text.slice(index + skillCommand[0].length).search(/\S/u);
  return (
    nameOffset < 0 ||
    !isInsideCode(index + skillCommand[0].length + nameOffset, codeRanges)
  );
}

export function resolveSkillCommandInvocation(params: {
  commandBodyNormalized: string;
  skillCommands: SkillCommandSpec[];
}): { command: SkillCommandSpec; args?: string } | null {
  const match = params.commandBodyNormalized.trim().match(/^\/([^\s]+)(?:\s+([\s\S]+))?$/);
  if (!match) {
    return null;
  }
  const commandName = normalizeOptionalLowercaseString(match[1]);
  const invocation =
    commandName === "skill" ? match[2]?.trim().match(/^([^\s]+)(?:\s+([\s\S]+))?$/) : match;
  if (!commandName || !invocation) {
    return null;
  }
  const command =
    commandName === "skill"
      ? findSkillCommand(params.skillCommands, invocation[1] ?? "")
      : params.skillCommands.find(
          (entry) => normalizeOptionalLowercaseString(entry.name) === commandName,
        );
  return command ? { command, args: invocation[2]?.trim() || undefined } : null;
}

export function expandBundleCommandPromptTemplate(
  template: string,
  args?: string,
  bundleFormat?: SkillCommandSpec["bundleFormat"],
): string {
  const normalizedArgs = args?.trim() ?? "";
  if (bundleFormat !== "claude") {
    if (template.includes("$ARGUMENTS")) {
      return template.replaceAll("$ARGUMENTS", () => normalizedArgs).trim();
    }
    const rendered = template.trim();
    return normalizedArgs ? `${rendered}\n\nUser input:\n${normalizedArgs}` : rendered;
  }
  let positional: string[] | undefined;
  let usedArgs = false;
  const rendered = template
    .replace(
      /(?:(?<!\\)\\)?\$(?:ARGUMENTS(?:\[(\d+)\])?|(\d+))/gu,
      (placeholder, index: string | undefined, shorthand: string | undefined) => {
        if (placeholder.startsWith("\\")) {
          return placeholder.slice(1);
        }
        const position = index ?? shorthand;
        const value =
          position === undefined
            ? normalizedArgs
            : (positional ??= splitPromptArgs(normalizedArgs))[Number(position)];
        if (value === undefined) {
          return placeholder;
        }
        usedArgs = true;
        return value;
      },
    )
    .trim();
  return normalizedArgs && !usedArgs ? `${rendered}\n\nUser input:\n${normalizedArgs}` : rendered;
}

export function expandExplicitSkillReferences(params: {
  text: string;
  skillCommands: SkillCommandSpec[];
  allSkillCommands?: SkillCommandSpec[];
  markdownCodeLiteral?: boolean;
}): { body: string; error?: string; skills: SkillCommandSpec[] } {
  const leadingSlash = hasLeadingSlashInvocation(params.text, params);
  const leadingInvocation = leadingSlash
    ? resolveSkillCommandInvocation({
        commandBodyNormalized: params.text,
        skillCommands: params.skillCommands,
      })
    : null;
  if (leadingInvocation?.command.promptTemplate) {
    return {
      body: expandBundleCommandPromptTemplate(
        leadingInvocation.command.promptTemplate,
        leadingInvocation.args,
        leadingInvocation.command.bundleFormat,
      ),
      skills: [leadingInvocation.command],
    };
  }
  const available: SkillCommandSpec[] = [];
  const allCommands = params.allSkillCommands ?? params.skillCommands;
  const isUnavailable = (candidate: SkillCommandSpec) => {
    const target = skillCommandTargetKey(candidate);
    return !params.skillCommands.some((cmd) => skillCommandTargetKey(cmd) === target);
  };
  let unavailable: SkillCommandSpec | undefined;
  if (leadingSlash) {
    if (leadingInvocation) {
      available.push(leadingInvocation.command);
    } else if (allCommands !== params.skillCommands) {
      const hidden = resolveSkillCommandInvocation({
        commandBodyNormalized: params.text,
        skillCommands: allCommands,
      })?.command;
      if (hidden && isUnavailable(hidden)) {
        unavailable = hidden;
      }
    }
  } else {
    const referenceable = params.skillCommands.filter((entry) => !entry.promptTemplate);
    const allReferenceable =
      allCommands !== params.skillCommands
        ? allCommands.filter((entry) => !entry.promptTemplate)
        : referenceable;
    const seen = new Set<string>();
    for (const name of skillReferenceNames(params.text, params.markdownCodeLiteral === true)) {
      const command = findSkillCommand(referenceable, name);
      if (command) {
        if (!seen.has(command.name)) {
          seen.add(command.name);
          available.push(command);
        }
      } else if (allReferenceable !== referenceable) {
        const hidden = findSkillCommand(allReferenceable, name);
        if (hidden && isUnavailable(hidden)) {
          unavailable = hidden;
          break;
        }
      }
    }
  }
  const error = unavailable
    ? `Skill "${unavailable.skillName}" is not available for this agent. Update the skill allowlist or choose an allowed skill.`
    : available.length > MAX_EXPLICIT_SKILL_REFERENCES
      ? `Too many skill references. Use at most ${MAX_EXPLICIT_SKILL_REFERENCES} skills in one message.`
      : undefined;
  if (error) {
    return { body: params.text, error, skills: [] };
  }
  if (available.length === 0) {
    return { body: params.text, skills: [] };
  }
  const referenceLines = available.map((skill) => {
    if (skill.modelVisible !== false || !skill.skillFile) {
      return `- ${skill.skillName}`;
    }
    const readPath = resolveSkillReadPath(
      {
        name: skill.skillName,
        filePath: skill.skillFile,
      },
      resolveSkillCommandFileHost(skill),
    );
    return `- ${skill.skillName} (SKILL.md: ${readPath})`;
  });
  if (referenceLines.some((line) => line.length > MAX_EXPLICIT_SKILL_REFERENCE_CHARS)) {
    return {
      body: params.text,
      error: `Skill reference metadata is too long. Keep each rendered reference at ${MAX_EXPLICIT_SKILL_REFERENCE_CHARS} characters or less.`,
      skills: [],
    };
  }
  const instructionPrefix = [
    "Use the following explicitly referenced skills for this request. Read each skill's SKILL.md before acting:",
    ...referenceLines,
    "",
    "User request:",
    "",
  ].join("\n");
  if (instructionPrefix.length > MAX_EXPLICIT_SKILL_INSTRUCTION_CHARS) {
    return {
      body: params.text,
      error:
        "Combined skill reference metadata is too long. Use fewer or shorter skill references.",
      skills: [],
    };
  }
  return {
    body: `${instructionPrefix}${params.text}`,
    skills: available,
  };
}
