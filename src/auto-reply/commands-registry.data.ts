import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { buildBuiltinChatCommands } from "./commands-registry.shared.js";
import type { ChatCommandDefinition } from "./commands-registry.types.js";
import { listThinkingLevels } from "./thinking.js";

let cachedCommands: ChatCommandDefinition[] | null = null;

export function resolveUsageCostArgument(args?: string) {
  const value = normalizeOptionalLowercaseString(args);
  return value?.startsWith("cost") ? value : undefined;
}

export function getChatCommands(): ChatCommandDefinition[] {
  if (!cachedCommands) {
    cachedCommands = buildBuiltinChatCommands({ listThinkingLevels });
    const usage = cachedCommands.find((command) => command.key === "usage");
    if (usage) {
      usage.activeRunSafe = (args) => resolveUsageCostArgument(args) === "cost";
    }
  }
  return cachedCommands;
}

export function listReservedChatSlashCommandNames(extraNames: string[] = []): Set<string> {
  const reserved = new Set<string>();
  for (const command of getChatCommands()) {
    if (command.nativeName) {
      reserved.add(command.nativeName);
    }
    for (const alias of command.textAliases) {
      reserved.add(alias.slice(1));
    }
  }
  for (const name of extraNames) {
    const trimmed = normalizeOptionalLowercaseString(name);
    if (trimmed) {
      reserved.add(trimmed);
    }
  }
  return reserved;
}
