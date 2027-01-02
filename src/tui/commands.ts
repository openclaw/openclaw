import type { SlashCommand } from "@earendil-works/pi-tui";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  listChatCommands,
  listChatCommandsForConfig,
  resolveTextCommand,
} from "../auto-reply/commands-registry.js";
import { listThinkingLevelLabels } from "../auto-reply/thinking.js";
import {
  appendSlashCommand,
  buildBuiltinSlashCommands,
  commandIsVisible,
  formatTuiLevelCommandUsage,
  isTuiBtwCommand,
  resolveTuiCommandDescriptor,
  shouldSubmitExactArgumentCompletion,
  TUI_COMMAND_DESCRIPTORS,
  type SlashCommandOptions,
  type TuiCommandHandlerName,
} from "./tui-command-rows.js";

export {
  formatTuiLevelCommandUsage,
  isTuiBtwCommand,
  resolveTuiCommandDescriptor,
  shouldSubmitExactArgumentCompletion,
  type TuiCommandHandlerName,
};

function resolveThinkingLevelLabels(options: SlashCommandOptions): string[] {
  return options.thinkingLevels?.length
    ? options.thinkingLevels.map((level) => level.label)
    : listThinkingLevelLabels(options.provider, options.model, undefined, options.agentRuntime);
}

export function parseCommand(input: string) {
  const sharedCommand = resolveTextCommand(input);
  if (sharedCommand) {
    return {
      name: sharedCommand.command.key,
      args: sharedCommand.args ?? "",
    };
  }
  const trimmed = input.replace(/^\//, "").trim();
  if (!trimmed) {
    return { name: "", args: "" };
  }
  const [rawName = "", ...rest] = trimmed.split(/\s+/);
  const normalized = normalizeLowercaseStringOrEmpty(rawName);
  const name = resolveTuiCommandDescriptor(normalized)?.name ?? normalized;
  return {
    name,
    args: name === "attach" ? trimmed.slice(rawName.length).trimStart() : rest.join(" ").trim(),
  };
}

export function getSlashCommands(options: SlashCommandOptions = {}): SlashCommand[] {
  const thinkLevels = resolveThinkingLevelLabels(options);
  const { commands, seen } = buildBuiltinSlashCommands(options, thinkLevels);

  const gatewayCommands = options.cfg ? listChatCommandsForConfig(options.cfg) : listChatCommands();
  for (const command of gatewayCommands) {
    const descriptor = resolveTuiCommandDescriptor(command.key);
    if (options.local && !seen.has(command.key) && !descriptor?.shared) {
      continue;
    }
    if (options.local && descriptor && !commandIsVisible(descriptor, true)) {
      continue;
    }
    const aliases = command.textAliases.length > 0 ? command.textAliases : [`/${command.key}`];
    for (const alias of aliases) {
      appendSlashCommand(commands, seen, alias, command.description, seen.get(command.key));
    }
  }

  for (const command of options.dynamicCommands ?? []) {
    const aliases = command.textAliases?.length ? command.textAliases : [command.name];
    for (const alias of aliases) {
      appendSlashCommand(commands, seen, alias, command.description);
    }
  }

  return commands;
}

export function helpText(options: SlashCommandOptions = {}): string {
  const thinkLevels = resolveThinkingLevelLabels(options).join("|");
  const commandHelp = TUI_COMMAND_DESCRIPTORS.flatMap((command) => {
    if (!command.help || !commandIsVisible(command, options.local === true)) {
      return [];
    }
    const lines = typeof command.help === "string" ? [command.help] : command.help;
    return lines.map((line) => line.replace("{thinkingLevels}", thinkLevels));
  });
  return [
    "Slash commands:",
    ...commandHelp,
    "",
    "Keyboard shortcuts:",
    "Enter: send message",
    "Shift+Enter or Ctrl+J: insert a newline",
    "Ctrl+V or Alt+V: paste image from clipboard (or paste/drop image file paths)",
  ].join("\n");
}

export function isTuiCommandImmediateWhileBusy(input: string, local: boolean): boolean {
  if (resolveTuiCommandDescriptor(parseCommand(input).name)?.handler) {
    return true;
  }
  const resolved = resolveTextCommand(input);
  if (!resolved) {
    return false;
  }
  const { key, activeRunSafe } = resolved.command;
  return (
    local ||
    key === "steer" ||
    activeRunSafe === true ||
    (typeof activeRunSafe === "function" && activeRunSafe(resolved.args ?? ""))
  );
}
