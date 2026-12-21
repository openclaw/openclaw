import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";

export const LOCAL_MODEL_POWER_SOURCES = ["pluggedIn", "onBattery"] as const;
export type LocalModelPowerSource = (typeof LOCAL_MODEL_POWER_SOURCES)[number];

/** Menu choices in ms; 0 never unloads. */
export const LOCAL_MODEL_UNLOAD_AFTER_MS = [300_000, 600_000, 900_000, 1_800_000, 3_600_000, 0];

export type LocalModelSettings = {
  preloadOnChatOpen: Record<LocalModelPowerSource, boolean>;
  unloadAfterMs: Record<LocalModelPowerSource, number>;
};

export type LocalModelChange =
  | { field: "preloadOnChatOpen"; source: LocalModelPowerSource; value: boolean }
  | { field: "unloadAfterMs"; source: LocalModelPowerSource; value: number };

/** Matches DEFAULT_LOCAL_MODEL_UNLOAD_AFTER_MS in src/agents/local-model-policy.ts. */
const DEFAULT_UNLOAD_AFTER_MS: Record<LocalModelPowerSource, number> = {
  pluggedIn: 0,
  onBattery: 600_000,
};

export function readLocalModelSettings(config: Record<string, unknown> | null): LocalModelSettings {
  const localModels = asNullableRecord(asNullableRecord(config?.models)?.localModels);
  const preload = asNullableRecord(localModels?.preloadOnChatOpen);
  const unload = asNullableRecord(localModels?.unloadAfterMs);
  const flag = (value: unknown) => (typeof value === "boolean" ? value : true);
  const delay = (source: LocalModelPowerSource) => {
    const value = unload?.[source];
    return typeof value === "number" ? value : DEFAULT_UNLOAD_AFTER_MS[source];
  };
  return {
    preloadOnChatOpen: { pluggedIn: flag(preload?.pluggedIn), onBattery: flag(preload?.onBattery) },
    unloadAfterMs: { pluggedIn: delay("pluggedIn"), onBattery: delay("onBattery") },
  };
}

export function applyLocalModelChange(
  settings: LocalModelSettings,
  change: LocalModelChange | null,
): LocalModelSettings {
  return change
    ? { ...settings, [change.field]: { ...settings[change.field], [change.source]: change.value } }
    : settings;
}

export function localModelPatch(change: LocalModelChange): Record<string, unknown> {
  return { models: { localModels: { [change.field]: { [change.source]: change.value } } } };
}

export type ProviderUnloadOverride = { provider: string; unloadAfterMs: number };

/** Providers whose localService.idleStopMs overrides these settings. */
export function readProviderUnloadOverrides(
  config: Record<string, unknown> | null,
): ProviderUnloadOverride[] {
  const providers = asNullableRecord(asNullableRecord(config?.models)?.providers) ?? {};
  return Object.entries(providers).flatMap(([provider, entry]) => {
    const idleStopMs = asNullableRecord(asNullableRecord(entry)?.localService)?.idleStopMs;
    return typeof idleStopMs === "number" ? [{ provider, unloadAfterMs: idleStopMs }] : [];
  });
}
