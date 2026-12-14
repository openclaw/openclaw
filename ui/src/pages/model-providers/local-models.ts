import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";

/** The power sources `models.localModels` keeps one value for, in column order. */
export const LOCAL_MODEL_POWER_SOURCES = ["pluggedIn", "onBattery"] as const;
export type LocalModelPowerSource = (typeof LOCAL_MODEL_POWER_SOURCES)[number];

/** Unload choices in milliseconds, in menu order; 0 never unloads. */
export const LOCAL_MODEL_UNLOAD_AFTER_MS = [300_000, 900_000, 1_800_000, 3_600_000, 0];

export type LocalModelSettings = {
  preloadOnChatOpen: Record<LocalModelPowerSource, boolean>;
  unloadAfterMs: Record<LocalModelPowerSource, number>;
};

/** One value written from Settings; a row edits one power source at a time. */
export type LocalModelChange =
  | { field: "preloadOnChatOpen"; source: LocalModelPowerSource; value: boolean }
  | { field: "unloadAfterMs"; source: LocalModelPowerSource; value: number };

/** Configured values, with the defaults for unset keys: preload on, never unload. */
export function readLocalModelSettings(config: Record<string, unknown> | null): LocalModelSettings {
  const localModels = asNullableRecord(asNullableRecord(config?.models)?.localModels);
  const preload = asNullableRecord(localModels?.preloadOnChatOpen);
  const unload = asNullableRecord(localModels?.unloadAfterMs);
  const flag = (value: unknown) => (typeof value === "boolean" ? value : true);
  const delay = (value: unknown) => (typeof value === "number" ? value : 0);
  return {
    preloadOnChatOpen: { pluggedIn: flag(preload?.pluggedIn), onBattery: flag(preload?.onBattery) },
    unloadAfterMs: { pluggedIn: delay(unload?.pluggedIn), onBattery: delay(unload?.onBattery) },
  };
}

/** The settings as they read once `change` is saved. */
export function applyLocalModelChange(
  settings: LocalModelSettings,
  change: LocalModelChange | null,
): LocalModelSettings {
  return change
    ? { ...settings, [change.field]: { ...settings[change.field], [change.source]: change.value } }
    : settings;
}

/** A merge patch that writes only the changed key. */
export function localModelPatch(change: LocalModelChange): Record<string, unknown> {
  return { models: { localModels: { [change.field]: { [change.source]: change.value } } } };
}

/** A provider's own localService.idleStopMs; it replaces both Unload after times (0 = never). */
export type ProviderUnloadOverride = { provider: string; unloadAfterMs: number };

/** The providers that set localService.idleStopMs, in config order. */
export function readProviderUnloadOverrides(
  config: Record<string, unknown> | null,
): ProviderUnloadOverride[] {
  const providers = asNullableRecord(asNullableRecord(config?.models)?.providers) ?? {};
  return Object.entries(providers).flatMap(([provider, entry]) => {
    const idleStopMs = asNullableRecord(asNullableRecord(entry)?.localService)?.idleStopMs;
    return typeof idleStopMs === "number" ? [{ provider, unloadAfterMs: idleStopMs }] : [];
  });
}
