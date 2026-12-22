import type { AgentToolSurfacePresentation } from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ToolSearchConfig as AuthoredToolSearchConfig } from "../config/types.tools.js";
import { isCronRunSessionKey } from "../sessions/session-key-utils.js";
import { readAgentConfigEntry } from "./agent-scope-config.js";
import type { ModelProfileToolSearchDefaults } from "./model-profile.types.js";
import { BASE_TOOL_SEARCH_DEFAULTS } from "./model-profiles/base.generated.js";
import { MAX_TOOL_SEARCH_RESULTS, type ToolSearchConfig } from "./tool-search-protocol.js";

export function listsFixedToolSet(sessionKey?: string): boolean {
  return Boolean(sessionKey) && !isCronRunSessionKey(sessionKey);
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

export function copyToolSearchConfig(
  config: ToolSearchConfig,
): AgentToolSurfacePresentation["toolSearch"] {
  const { enabled, mode, searchDefaultLimit, maxSearchLimit, include, exclude } = config;
  const copySelectors = (selectors: NonNullable<ToolSearchConfig["include"]>) =>
    selectors.map(({ source, name }) => ({
      ...(source === undefined ? {} : { source }),
      ...(name === undefined ? {} : { name }),
    }));
  return {
    enabled,
    mode,
    searchDefaultLimit,
    maxSearchLimit,
    ...(include === undefined ? {} : { include: copySelectors(include) }),
    ...(exclude === undefined ? {} : { exclude: copySelectors(exclude) }),
  };
}

function freezeToolSearchConfig(
  snapshot: AgentToolSurfacePresentation["toolSearch"],
): ToolSearchConfig {
  for (const selectors of [snapshot.include, snapshot.exclude]) {
    if (selectors !== undefined) {
      selectors.forEach(Object.freeze);
      Object.freeze(selectors);
    }
  }
  return Object.freeze(snapshot);
}

export function boundPreparedToolSearchConfig(config: ToolSearchConfig): ToolSearchConfig {
  const snapshot = copyToolSearchConfig(config);
  const { maxSearchLimit, searchDefaultLimit } = snapshot;
  if (
    !Number.isInteger(maxSearchLimit) ||
    !Number.isInteger(searchDefaultLimit) ||
    maxSearchLimit < 1 ||
    searchDefaultLimit < 1
  ) {
    throw new RangeError("Prepared Tool Search limits must be positive integers.");
  }
  Object.assign(snapshot, clampToolSearchLimits(maxSearchLimit, searchDefaultLimit));
  return freezeToolSearchConfig(snapshot);
}

export function withAgentToolSearch(
  config: OpenClawConfig | undefined,
  agentId?: string,
): OpenClawConfig | undefined {
  if (!config || !agentId) {
    return config;
  }
  const enabled = readAgentConfigEntry(config, agentId)?.tools?.toolSearch;
  if (enabled === undefined) {
    return config;
  }
  const inherited = config.tools?.toolSearch;
  const toolSearch = typeof inherited === "object" ? { ...inherited, enabled } : enabled;
  return { ...config, tools: { ...config.tools, toolSearch } };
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
  return freezeToolSearchConfig(
    copyToolSearchConfig({
      enabled: raw.enabled ?? configured,
      mode: raw.mode ?? profileDefaults.mode ?? BASE_TOOL_SEARCH_DEFAULTS.mode,
      ...clampToolSearchLimits(
        requestedMaxSearchLimit,
        requestedSearchDefaultLimit,
        recordLimitAdjustment,
      ),
      ...(raw.include !== undefined ? { include: raw.include } : {}),
      ...(raw.exclude !== undefined ? { exclude: raw.exclude } : {}),
    }),
  );
}
