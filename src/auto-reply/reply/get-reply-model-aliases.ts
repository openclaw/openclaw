import { listModelAliasCandidates } from "../../agents/model-selection-shared.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";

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
