import { floorPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveEffectiveCompactionReserveTokens } from "./agent-compaction-constants.js";
import type { SettingsManager } from "./sessions/settings-manager.js";

export const DEFAULT_AGENT_COMPACTION_RESERVE_TOKENS_FLOOR = 20_000;

export function applyAgentCompactionSettingsFromConfig(params: {
  settingsManager: SettingsManager;
  cfg?: OpenClawConfig;
  agentId?: string;
  contextTokenBudget?: number;
}): void {
  const currentReserveTokens = params.settingsManager.getCompactionReserveTokens();
  const currentKeepRecentTokens = params.settingsManager.getCompactionKeepRecentTokens();
  const compactionCfg = params.cfg?.agents?.defaults?.compaction;
  const configuredEnabled = compactionCfg?.enabled;

  const configuredKeepRecentTokens = compactionCfg?.keepRecentTokens;
  const contextTokenBudget = floorPositiveFiniteNumber(params.contextTokenBudget);
  const requestedReserveTokens = Math.max(
    currentReserveTokens,
    DEFAULT_AGENT_COMPACTION_RESERVE_TOKENS_FLOOR,
  );
  const targetReserveTokens =
    contextTokenBudget === undefined
      ? requestedReserveTokens
      : resolveEffectiveCompactionReserveTokens({
          contextTokenBudget,
          reserveTokens: requestedReserveTokens,
        });
  const targetKeepRecentTokens = configuredKeepRecentTokens ?? currentKeepRecentTokens;

  const overrides: { reserveTokens?: number; keepRecentTokens?: number } = {};
  if (targetReserveTokens !== currentReserveTokens) {
    overrides.reserveTokens = targetReserveTokens;
  }
  if (targetKeepRecentTokens !== currentKeepRecentTokens) {
    overrides.keepRecentTokens = targetKeepRecentTokens;
  }

  const shouldApplyEnabled =
    configuredEnabled !== undefined &&
    params.settingsManager.getCompactionEnabled() !== configuredEnabled;
  if (shouldApplyEnabled) {
    params.settingsManager.setCompactionEnabled(configuredEnabled);
  }
  if (Object.keys(overrides).length > 0) {
    params.settingsManager.applyOverrides({ compaction: overrides });
  }
}
