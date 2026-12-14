import {
  normalizeCommandBody,
  resolveTextCommand,
} from "../auto-reply/commands-registry-normalize.js";
import { resolveUsageCostArgument } from "../auto-reply/commands-registry.shared.js";

export { loadCommandArgMenuModelCatalog } from "../auto-reply/command-arg-menu-catalog.js";
export { normalizeCommandBody };
export { shouldHandleTextCommands } from "../auto-reply/commands-text-routing.js";

export function isUsageCostCommand(body: string, botUsername?: string): boolean {
  const parsed = resolveTextCommand(normalizeCommandBody(body, { botUsername }));
  return parsed?.command.key === "usage" && resolveUsageCostArgument(parsed.args) !== undefined;
}
