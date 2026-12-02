import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ToolSearchConfig as AuthoredToolSearchConfig } from "../config/types.tools.js";
import { isCronRunSessionKey } from "../sessions/session-key-utils.js";
import { BASE_TOOL_SEARCH_DEFAULTS, type ModelProfileToolSearchDefaults } from "./model-profile.js";
import { MAX_TOOL_SEARCH_RESULTS, type ToolSearchConfig } from "./tool-search-protocol.js";

/** In `tools` mode without selectors a session lists one set; an isolated cron run has none to share. */
export function listsFixedToolSet(c: ToolSearchConfig, on: boolean, sessionKey?: string): boolean {
  return on && c.mode === "tools" && !c.include && !c.exclude && !isCronRunSessionKey(sessionKey);
}

export type ToolSearchLimitAdjustment = {
  requested: number;
  effective: number;
} & (
  | { field: "maxSearchLimit"; reason: "protocol-cap" }
  | { field: "searchDefaultLimit"; reason: "max-search-limit" }
);

function clampToolSearchLimits(
  requestedMaxSearchLimit: number,
  requestedSearchDefaultLimit: number,
  recordLimitAdjustment?: (adjustment: ToolSearchLimitAdjustment) => void,
) {
  const maxSearchLimit = Math.min(MAX_TOOL_SEARCH_RESULTS, requestedMaxSearchLimit);
  const searchDefaultLimit = Math.min(maxSearchLimit, requestedSearchDefaultLimit);
  if (requestedMaxSearchLimit > maxSearchLimit) {
    recordLimitAdjustment?.({
      field: "maxSearchLimit",
      requested: requestedMaxSearchLimit,
      effective: maxSearchLimit,
      reason: "protocol-cap",
    });
  }
  if (requestedSearchDefaultLimit > searchDefaultLimit) {
    recordLimitAdjustment?.({
      field: "searchDefaultLimit",
      requested: requestedSearchDefaultLimit,
      effective: searchDefaultLimit,
      reason: "max-search-limit",
    });
  }
  return { searchDefaultLimit, maxSearchLimit };
}

/** Apply the same limit cap when prepared settings enter through the SDK or worker transport. */
export function boundPreparedToolSearchConfig(
  config: Readonly<ToolSearchConfig>,
): ToolSearchConfig {
  const { maxSearchLimit, searchDefaultLimit } = config;
  if (
    !Number.isInteger(maxSearchLimit) ||
    !Number.isInteger(searchDefaultLimit) ||
    maxSearchLimit < 1 ||
    searchDefaultLimit < 1
  ) {
    throw new RangeError("Prepared Tool Search limits must be positive integers.");
  }
  const limits = clampToolSearchLimits(maxSearchLimit, searchDefaultLimit);
  // Reuse the owner's frozen data properties. Snapshot other inputs so advertised and
  // executed limits stay in sync if the caller modifies its object or uses getters.
  if (
    Object.isFrozen(config) &&
    Object.getOwnPropertyDescriptor(config, "maxSearchLimit")?.value === limits.maxSearchLimit &&
    Object.getOwnPropertyDescriptor(config, "searchDefaultLimit")?.value ===
      limits.searchDefaultLimit
  ) {
    return config;
  }
  return Object.freeze({ ...config, ...limits });
}

export function resolveToolSearchConfig(
  config?: OpenClawConfig,
  profileDefaults: Readonly<Partial<ModelProfileToolSearchDefaults>> = BASE_TOOL_SEARCH_DEFAULTS,
  recordLimitAdjustment?: (adjustment: ToolSearchLimitAdjustment) => void,
): ToolSearchConfig {
  const setting = config?.tools?.toolSearch;
  const raw: Exclude<AuthoredToolSearchConfig, boolean> =
    setting === undefined || typeof setting === "boolean"
      ? { enabled: setting ?? profileDefaults.enabled ?? BASE_TOOL_SEARCH_DEFAULTS.enabled }
      : setting;
  const configured = Object.keys(raw).some((key) => key !== "enabled");
  const requestedMaxSearchLimit =
    raw.maxSearchLimit ??
    profileDefaults.maxSearchLimit ??
    BASE_TOOL_SEARCH_DEFAULTS.maxSearchLimit;
  const requestedSearchDefaultLimit =
    raw.searchDefaultLimit ??
    profileDefaults.searchDefaultLimit ??
    BASE_TOOL_SEARCH_DEFAULTS.searchDefaultLimit;
  return Object.freeze({
    enabled: raw.enabled ?? configured,
    mode: raw.mode ?? profileDefaults.mode ?? BASE_TOOL_SEARCH_DEFAULTS.mode,
    ...clampToolSearchLimits(
      requestedMaxSearchLimit,
      requestedSearchDefaultLimit,
      recordLimitAdjustment,
    ),
    ...(raw.include !== undefined ? { include: raw.include } : {}),
    ...(raw.exclude !== undefined ? { exclude: raw.exclude } : {}),
  });
}
