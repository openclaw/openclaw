import { findMarkdownCodeRegions } from "../../../../packages/markdown-core/src/markdown-code-regions.js";
import { commandGlyph } from "../../components/command-glyph.ts";
import type { IconName } from "../../components/icon-data.ts";
import { listen } from "../reactive/listener.ts";
import {
  getSkillDisplayName,
  SLASH_COMMANDS,
  subscribeSlashCommands,
  type SlashCommandDef,
} from "./commands.ts";
import {
  LEADING_SKILL_COMMAND_ARGUMENT,
  LEADING_SKILL_COMMAND_TOKEN,
  SKILL_REFERENCE_TOKEN,
} from "./skill-reference-token.ts";

export { subscribeSlashCommands } from "./commands.ts";

const lowerCase = /[a-z]/u;
const leadingSlash = /^\s*\//u;

export type ComposerSkillReference = {
  start: number;
  end: number;
  name: string;
  label: string;
  /** Offset of the leading `/` when the reference is a slash invocation. */
  invocation?: number;
  /** The glyph the slash and `$` menus show for this command (`commandGlyph`). */
  icon?: IconName;
};

function slashLookup(name: string) {
  return name.toLowerCase().replace(/[\s_]+/gu, "-");
}

/** A draft or message invokes a skill only from its first token, mirroring the
 * gateway: `/name` matches a skill command name exactly (ignoring case), and
 * the reserved `/skill <name>` form uses dash-normalized lookup. Aliases,
 * built-in and plugin commands, unknown names and paths never resolve. */
export function readLeadingSkillCommand(
  value: string,
  commands: readonly SlashCommandDef[] = SLASH_COMMANDS,
): ComposerSkillReference | undefined {
  const match = LEADING_SKILL_COMMAND_TOKEN.exec(value);
  if (!match) {
    return undefined;
  }
  const token = match[1]!;
  const invocation = match[0].length - token.length - 1;
  const skills = commands.filter((item) => item.source === "skill");
  if (token.toLowerCase() === "skill") {
    const argumentStart = match[0].length;
    const argument = LEADING_SKILL_COMMAND_ARGUMENT.exec(value.slice(argumentStart));
    if (!argument) {
      return undefined;
    }
    const name = argument[1]!;
    const lookup = slashLookup(name);
    // The gateway's reserved form matches command names (dash-normalized) only.
    const command = skills.find(
      (item) =>
        slashLookup(item.name) === lookup ||
        (item.skillName && slashLookup(item.skillName) === lookup),
    );
    const start = argumentStart + argument[0].length - name.length;
    return command
      ? {
          start,
          end: start + name.length,
          name: command.name,
          label: getSkillDisplayName(command),
          invocation,
          icon: commandGlyph(command),
        }
      : undefined;
  }
  const lookup = token.toLowerCase();
  // The gateway's generic form matches command names only, never aliases: exactly
  // first, then ignoring the `-`/`_` difference (`/add-alias` runs `add_alias`).
  const command =
    skills.find((item) => item.name.toLowerCase() === lookup) ??
    skills.find((item) => slashLookup(item.name) === slashLookup(token));
  return command
    ? {
        start: invocation,
        end: invocation + token.length + 1,
        name: command.name,
        label: getSkillDisplayName(command),
        invocation,
        icon: commandGlyph(command),
      }
    : undefined;
}

function readLeadingRegisteredCommand(
  value: string,
  commands: readonly SlashCommandDef[],
): ComposerSkillReference | undefined {
  const match = LEADING_SKILL_COMMAND_TOKEN.exec(value);
  if (!match) {
    return undefined;
  }
  const token = match[1]!;
  const lookup = token.toLowerCase();
  if (lookup === "skill") {
    return undefined;
  }
  const command = commands.find(
    (item) =>
      item.source !== "skill" &&
      (item.name.toLowerCase() === lookup ||
        item.aliases?.some((alias) => alias.toLowerCase() === lookup)),
  );
  if (!command) {
    return undefined;
  }
  const end = match[0].length;
  const start = end - token.length - 1;
  return {
    start,
    end,
    name: command.name,
    label: value.slice(start, end),
    invocation: start,
    icon: commandGlyph(command),
  };
}

function isEditing(reference: ComposerSkillReference, editingAt?: number) {
  return editingAt !== undefined && reference.start < editingAt && editingAt <= reference.end;
}

/** Presentation only: the canonical $command or /command remains the draft and
 * wire format. A slash-command draft can show only its leading command invocation
 * (the gateway does not expand `$` references in command arguments). Unknown
 * names, paths, shell variables, escaped dollars and code stay ordinary text. */
export function readComposerSkillReferences(
  value: string,
  editingAt?: number,
  commands: readonly SlashCommandDef[] = SLASH_COMMANDS,
): ComposerSkillReference[] {
  if (leadingSlash.test(value)) {
    const reference =
      readLeadingSkillCommand(value, commands) ?? readLeadingRegisteredCommand(value, commands);
    if (!reference || isEditing(reference, editingAt)) {
      return [];
    }
    // Indented drafts render as code blocks, so their command text stays literal.
    return findMarkdownCodeRegions(value).some(
      (region) => region.start <= reference.start && reference.start < region.end,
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
    if (!lowerCase.test(name) || isEditing({ start, end, name, label: name }, editingAt)) {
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
      references.push({
        start,
        end,
        name: command.name,
        label: getSkillDisplayName(command),
        icon: commandGlyph(command),
      });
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
        // Leading invocations keep their `/` (and any `/skill ` prefix) so the
        // Markdown rule can anchor them to the start of the message.
        ({ start, end, label, invocation, icon }) =>
          [markdown.slice(invocation ?? start, end), label, icon] as const,
      )
    : undefined;
}

/** Native drafts need only prove absence. Leave any possible reference (even an
 * unknown name) to the parser, since the caret or catalog may admit it later. */
export function createNativeSkillProbe(
  node: HTMLTextAreaElement,
  requestActivation: () => void,
  signal: AbortSignal,
) {
  const dispose = subscribeSlashCommands(requestActivation);
  listen(node, "selectionchange", requestActivation, { signal });
  let inspected: string | undefined;
  let literalEnd: number | undefined;
  let insertion: { data: string; start: number; end: number } | undefined;

  function mightHaveReferences() {
    const value = node.value;
    if (value !== inspected) {
      inspected = value;
      insertion = undefined;
      literalEnd = -1;
      if (leadingSlash.test(value)) {
        // Any leading command token may resolve; the exact parser decides.
        literalEnd = undefined;
        return true;
      }
      for (const match of value.matchAll(SKILL_REFERENCE_TOKEN)) {
        if (lowerCase.test(match[1]!)) {
          literalEnd = undefined;
          break;
        }
        literalEnd = match.index + match[0].length;
      }
    }
    return literalEnd === undefined;
  }

  return {
    dispose,
    hasReferences(editingValue?: string) {
      return (
        mightHaveReferences() &&
        readComposerSkillReferences(
          node.value,
          editingValue === node.value ? node.selectionStart : undefined,
        ).length > 0
      );
    },
    beforeInput(event: InputEvent) {
      const { data } = event;
      const start = node.selectionStart;
      // The delimiter immediately after the last token must survive the edit.
      insertion =
        event.isTrusted &&
        !event.isComposing &&
        event.inputType === "insertText" &&
        data &&
        !data.includes("$") &&
        !data.includes("/") &&
        literalEnd !== undefined &&
        start > literalEnd &&
        node.value === inspected
          ? {
              data,
              start,
              end: node.selectionEnd,
            }
          : undefined;
    },
    input(event: InputEvent) {
      const value = node.value;
      if (
        insertion &&
        inspected !== undefined &&
        event.isTrusted &&
        !event.isComposing &&
        event.inputType === "insertText" &&
        event.data === insertion.data &&
        value.length ===
          inspected.length + insertion.start - insertion.end + insertion.data.length &&
        node.selectionStart === insertion.start + insertion.data.length &&
        // A later beforeinput listener can rewrite the draft without changing its length.
        value.startsWith(inspected.slice(0, insertion.start)) &&
        value.startsWith(insertion.data, insertion.start) &&
        value.endsWith(inspected.slice(insertion.end))
      ) {
        inspected = value;
      }
      insertion = undefined;
    },
  };
}
