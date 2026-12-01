import type { ProfileUsageStats } from "./types.js";

const MAX_MODEL_COOLDOWNS = 128;

export function readModelCooldown(
  stats: ProfileUsageStats,
  modelId?: string | null,
): number | undefined {
  const key = modelId?.trim();
  const windows = stats.modelCooldowns;
  return key && windows && Object.hasOwn(windows, key) ? windows[key] : undefined;
}

export function boundModelCooldowns(
  entries: [string, number][],
): ProfileUsageStats["modelCooldowns"] {
  if (entries.length > MAX_MODEL_COOLDOWNS) {
    entries.sort((left, right) => right[1] - left[1]);
    entries.length = MAX_MODEL_COOLDOWNS;
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function keepActiveModelCooldowns(
  windows: ProfileUsageStats["modelCooldowns"],
  now: number,
  settledModel?: string,
): ProfileUsageStats["modelCooldowns"] {
  if (!windows) {
    return undefined;
  }
  const key = settledModel?.trim();
  const entries = Object.entries(windows);
  const kept = entries.filter(([model, until]) => model !== key && until > now);
  return kept.length === entries.length
    ? windows
    : kept.length
      ? Object.fromEntries(kept)
      : undefined;
}
