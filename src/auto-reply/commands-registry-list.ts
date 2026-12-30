import { isCommandFlagEnabled } from "../config/commands.flags.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  isRecoveredSkillCommand,
  recordRecoveredSkillCommand,
} from "../skills/discovery/skill-command-provenance.js";
import type { SkillCommandSpec } from "../skills/types.js";
import { getChatCommands } from "./commands-registry.data.js";
import type { ChatCommandDefinition } from "./commands-registry.types.js";

export function listChatCommands(params?: {
  skillCommands?: SkillCommandSpec[];
}): ChatCommandDefinition[] {
  const commands = [...getChatCommands()];
  for (const spec of params?.skillCommands ?? []) {
    const command: ChatCommandDefinition = {
      key: `skill:${spec.skillName}`,
      nativeName: spec.name,
      description: spec.description,
      textAliases: [`/${spec.name}`],
      acceptsArgs: true,
      argsParsing: "none",
      scope: "both",
      category: "tools",
    };
    if (spec.descriptionLocalizations) {
      command.descriptionLocalizations = spec.descriptionLocalizations;
    }
    if (isRecoveredSkillCommand(spec)) {
      recordRecoveredSkillCommand(command);
    }
    commands.push(command);
  }
  return commands;
}

export function isCommandEnabled(cfg: OpenClawConfig, commandKey: string): boolean {
  return commandKey === "config" ||
    commandKey === "mcp" ||
    commandKey === "plugins" ||
    commandKey === "debug" ||
    commandKey === "bash"
    ? isCommandFlagEnabled(cfg, commandKey)
    : true;
}

export function listChatCommandsForConfig(
  cfg: OpenClawConfig,
  params?: { skillCommands?: SkillCommandSpec[] },
): ChatCommandDefinition[] {
  return listChatCommands(params).filter((command) => isCommandEnabled(cfg, command.key));
}
