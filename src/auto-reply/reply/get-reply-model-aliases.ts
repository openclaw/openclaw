import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { listModelAliasCandidates } from "../../agents/model-selection-shared.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { listReservedChatSlashCommandNames } from "../commands-registry.data.js";

export function filterCommandModelAliases(
  aliases: readonly string[],
  skillCommands: readonly { name: string }[] = [],
): string[] {
  if (aliases.length === 0) {
    return [];
  }
  const reserved = listReservedChatSlashCommandNames();
  for (const skill of skillCommands) {
    reserved.add(normalizeLowercaseStringOrEmpty(skill.name));
  }
  return aliases.filter((alias) => !reserved.has(normalizeLowercaseStringOrEmpty(alias)));
}

const DEFAULT_MODEL_SHORTCUT_PATTERN = /\/default(?=$|\s|:)/i;

export function listCommandModelAliases(
  cfg: OpenClawConfig,
  agentId: string | undefined,
  commandText: string,
): string[] {
  if (!commandText.includes("/")) {
    return [];
  }
  const aliases = listModelAliasCandidates(cfg, agentId)
    .map((candidate) => candidate.alias)
    .filter(Boolean);
  return DEFAULT_MODEL_SHORTCUT_PATTERN.test(commandText) ? [...aliases, "default"] : aliases;
}
