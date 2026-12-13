/** Applies configured agent compaction settings. */
import { floorPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveEffectiveCompactionReserveTokens } from "./agent-compaction-constants.js";
import type { SettingsManager } from "./sessions/settings-manager.js";

export const DEFAULT_AGENT_COMPACTION_RESERVE_TOKENS_FLOOR = 20_000;

/** Applies configured compaction reserve/keep-recent settings to an agent settings manager. */
export function applyAgentCompactionSettingsFromConfig(params: {
  settingsManager: SettingsManager;
  cfg?: OpenClawConfig;
  agentId?: string;
  /** When known, the resolved context window budget for the current model. */
  contextTokenBudget?: number;
}): void {
  const currentReserveTokens = params.settingsManager.getCompactionReserveTokens();
  const currentKeepRecentTokens = params.settingsManager.getCompactionKeepRecentTokens();
  const compactionCfg = params.cfg?.agents?.defaults?.compaction;
  // Omission preserves embedded/project settings. OpenClaw config reloads create a new
  // prepared manager; same-manager resource reloads reuse cfg and reapply explicit values.
  const configuredEnabled = compactionCfg?.enabled;

  const configuredKeepRecentTokens = compactionCfg?.keepRecentTokens;
  const contextTokenBudget = floorPositiveFiniteNumber(params.contextTokenBudget);
  const requestedReserveTokens = Math.max(
    currentReserveTokens,
    DEFAULT_AGENT_COMPACTION_RESERVE_TOKENS_FLOOR,
  );
  // Cap the final effective reserve, not only its floor; otherwise small models compact at token one.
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
