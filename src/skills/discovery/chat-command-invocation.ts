import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
} from "@openclaw/normalization-core/string-coerce";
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
  const exact = skillCommands.find(
    (entry) =>
      normalizeSkillCommandLookup(entry.name) === normalized ||
      normalizeSkillCommandLookup(entry.skillName) === normalized,
  );
  if (exact) {
    return exact;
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

function codeSpanRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let fence: { marker: string; start: number } | undefined;
  let offset = 0;
  for (const line of text.split("\n")) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/u.exec(line);
    if (fence) {
      if (
        fenceMatch &&
        fenceMatch[1]?.[0] === fence.marker[0] &&
        (fenceMatch[1]?.length ?? 0) >= fence.marker.length
      ) {
        ranges.push([fence.start, offset + line.length]);
        fence = undefined;
      }
    } else if (fenceMatch?.[1]) {
      fence = { marker: fenceMatch[1], start: offset };
    }
    offset += line.length + 1;
  }
  if (fence) {
    ranges.push([fence.start, text.length]);
  }
  const inFence = (index: number) => ranges.some(([start, end]) => index >= start && index < end);
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== "`" || isEscapedReference(text, index) || inFence(index)) {
      continue;
    }
    let runEnd = index;
    while (text[runEnd] === "`") {
      runEnd += 1;
    }
    const runLength = runEnd - index;
    if (runLength >= 3) {
      index = runEnd - 1;
      continue;
    }
    let cursor = runEnd;
    let closed = false;
    while (cursor < text.length) {
      const next = text.indexOf("`", cursor);
      if (next === -1) {
        break;
      }
      let nextEnd = next;
      while (text[nextEnd] === "`") {
        nextEnd += 1;
      }
      if (nextEnd - next === runLength && !isEscapedReference(text, next)) {
        ranges.push([index, nextEnd]);
        index = nextEnd - 1;
        closed = true;
        break;
      }
      cursor = nextEnd;
    }
    if (!closed) {
      index = runEnd - 1;
    }
  }
  return ranges;
}

function* skillReferenceNames(text: string): IterableIterator<string> {
  const codeRanges = text.includes("`") ? codeSpanRanges(text) : [];
  const inCode = (index: number) =>
    codeRanges.some(([start, end]) => index >= start && index < end);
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

export function hasSkillReferenceCandidate(text: string): boolean {
  return !skillReferenceNames(text).next().done;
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
}): { body: string; error?: string; skills: SkillCommandSpec[] } {
  const leadingSlash = params.text.trimStart().startsWith("/");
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
    for (const name of skillReferenceNames(params.text)) {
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
