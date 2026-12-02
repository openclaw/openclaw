import { listModelAliasCandidates } from "../../agents/model-selection-shared.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";

// Earlier directives can be stripped before the parser checks the left boundary.
const DEFAULT_MODEL_SHORTCUT_PATTERN = /\/default(?=$|\s|:)/i;

/**
 * Lists `/<alias>` model shorthands a slash message may use. `/default` is a
 * built-in shorthand for `/model default`; it joins only when present so
 * ordinary slash text skips the command-registry load aliases require.
 */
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
