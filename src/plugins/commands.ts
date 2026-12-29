import { clearPluginCommands, registerPluginCommand } from "./command-registration.js";
import {
  listRegisteredPluginAgentPromptGuidance,
  type RegisteredPluginCommand,
} from "./command-registry-state.js";
import {
  executeRegisteredPluginCommand,
  type PluginCommandExecutionParams,
} from "./plugin-command-execution.js";
import { matchRegisteredPluginCommand } from "./plugin-command-matcher.js";
import {
  pluginCommandSupportsChannel,
  projectPluginCommandNativeMetadata,
} from "./plugin-command-metadata.js";
import { listRegisteredPluginCommands } from "./plugin-command-registry.js";
import { requireActivePluginRegistry } from "./runtime.js";
import type { PluginCommandResult } from "./types.js";

export { clearPluginCommands, listRegisteredPluginAgentPromptGuidance, registerPluginCommand };

export function matchPluginCommand(
  commandBody: string,
  options: { channel?: string } = {},
): { command: RegisteredPluginCommand; args?: string } | null {
  const registry = requireActivePluginRegistry();
  return matchRegisteredPluginCommand({
    commands: listRegisteredPluginCommands(registry),
    commandBody,
    channel: options.channel,
    aliasScope: { kind: "all" },
  });
}

export function executePluginCommand(params: {
  -readonly [
    Key in keyof PluginCommandExecutionParams as Exclude<Key, "runtimeContext">
  ]: PluginCommandExecutionParams[Key];
}): Promise<PluginCommandResult>;
export async function executePluginCommand(
  params: PluginCommandExecutionParams,
): Promise<PluginCommandResult> {
  return await executeRegisteredPluginCommand(requireActivePluginRegistry(), params);
}

export function listPluginCommands(channel?: string): Array<{
  name: string;
  description: string;
  pluginId: string;
  acceptsArgs: boolean;
}> {
  return listRegisteredPluginCommands(requireActivePluginRegistry())
    .filter((command) => pluginCommandSupportsChannel(command, channel))
    .map((command) => ({
      name: channel ? projectPluginCommandNativeMetadata(command, channel).name : command.name,
      description: command.description,
      pluginId: command.pluginId,
      acceptsArgs: command.acceptsArgs ?? false,
    }));
}
