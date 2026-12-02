import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ToolSearchConfig as AuthoredToolSearchConfig } from "../config/types.tools.js";
import { isCronRunSessionKey } from "../sessions/session-key-utils.js";
import { BASE_TOOL_SEARCH_DEFAULTS, type ModelProfileToolSearchDefaults } from "./model-profile.js";
import { MAX_TOOL_SEARCH_RESULTS, type ToolSearchConfig } from "./tool-search-protocol.js";

/** In `tools` mode without selectors a session lists one set; an isolated cron run has none to share. */
export function listsFixedToolSet(c: ToolSearchConfig, on: boolean, sessionKey?: string): boolean {
  return on && c.mode === "tools" && !c.include && !c.exclude && !isCronRunSessionKey(sessionKey);
}

export function resolveToolSearchConfig(
  config?: OpenClawConfig,
  profileDefaults: Readonly<Partial<ModelProfileToolSearchDefaults>> = BASE_TOOL_SEARCH_DEFAULTS,
): ToolSearchConfig {
  const setting = config?.tools?.toolSearch;
  const raw: Exclude<AuthoredToolSearchConfig, boolean> =
    setting === undefined || typeof setting === "boolean"
      ? { enabled: setting ?? profileDefaults.enabled ?? BASE_TOOL_SEARCH_DEFAULTS.enabled }
      : setting;
  const configured = Object.keys(raw).some((key) => key !== "enabled");
  const maxSearchLimit = Math.min(
    MAX_TOOL_SEARCH_RESULTS,
    raw.maxSearchLimit ??
      profileDefaults.maxSearchLimit ??
      BASE_TOOL_SEARCH_DEFAULTS.maxSearchLimit,
  );
  return {
    enabled: raw.enabled ?? configured,
    mode: raw.mode ?? profileDefaults.mode ?? BASE_TOOL_SEARCH_DEFAULTS.mode,
    searchDefaultLimit: Math.min(
      maxSearchLimit,
      raw.searchDefaultLimit ??
        profileDefaults.searchDefaultLimit ??
        BASE_TOOL_SEARCH_DEFAULTS.searchDefaultLimit,
    ),
    maxSearchLimit,
    ...(raw.include !== undefined ? { include: raw.include } : {}),
    ...(raw.exclude !== undefined ? { exclude: raw.exclude } : {}),
  };
}
