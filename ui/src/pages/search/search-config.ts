import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { WebSearchStatusResult } from "../../../../packages/gateway-protocol/src/schema/web-search.ts";
import type { ModelCatalogEntry } from "../../api/types.ts";
import { configSettingId, isConfigSettingWithin } from "../../lib/config-setting-id.ts";
import type { RuntimeConfigState } from "../../lib/config/config-state-model.ts";

export function readConfigValue(config: unknown, path: readonly (string | number)[]): unknown {
  return path.reduce<unknown>((value, segment) => {
    if (Array.isArray(value) && typeof segment === "number") {
      return value[segment];
    }
    return isRecord(value) && typeof segment === "string" && Object.hasOwn(value, segment)
      ? value[segment]
      : undefined;
  }, config);
}

export function searchConfigRevision(state: Readonly<RuntimeConfigState>): string {
  const snapshot = state.configSnapshot;
  return JSON.stringify([
    snapshot?.hash ?? null,
    snapshot?.configRevisionHash ?? null,
    snapshot?.appliedConfigHash ?? null,
  ]);
}

export function isSearchConfigSettled(state: Readonly<RuntimeConfigState>): boolean {
  return (
    state.connected &&
    state.configSnapshot?.valid === true &&
    !state.configLoading &&
    !state.configSaving &&
    !state.configApplying &&
    !state.configFormDirty &&
    !state.configNeedsApply &&
    !state.configRecoveryError &&
    (state.configAutoSaveStatus === "idle" || state.configAutoSaveStatus === "saved")
  );
}

export function searchModelOptions(
  catalog: readonly ModelCatalogEntry[],
  defaultRef: string | undefined,
  defaultLabel: string,
) {
  const byName = Map.groupBy(catalog, (entry) => entry.name.trim());
  const options = catalog.map((entry) => {
    const value = `${entry.provider}/${entry.id}`;
    const name = entry.name.trim();
    const label = name && byName.get(name)!.length > 1 ? `${name} (${value})` : name || value;
    return { value, label, provider: entry.provider };
  });
  const name = options.find((option) => option.value === defaultRef)?.label ?? defaultRef;
  return [{ value: "", label: name ? `${defaultLabel} · ${name}` : defaultLabel }, ...options];
}

type SearchProvider = WebSearchStatusResult["providers"][number];

export function linkedSearchProvider(status: WebSearchStatusResult | null, id: string | null) {
  if (!id) {
    return undefined;
  }
  return status?.providers.find(
    (provider) =>
      (provider.credential && configSettingId(provider.credential.path) === id) ||
      isConfigSettingWithin(id, configSettingId(provider.configPath)),
  )?.id;
}

export function isProviderReady(provider: SearchProvider): boolean {
  return provider.available && provider.configured;
}

/** Opens the provider the operator named, or the one in use that still needs setup. */
export function providerToOpen(status: WebSearchStatusResult): string {
  const preferred = status.providers.find(
    (provider) => provider.id === (status.provider ?? status.route.provider),
  );
  return preferred && (status.provider || !isProviderReady(preferred)) ? preferred.id : "";
}

export function routeStatusKind(status: WebSearchStatusResult): "ok" | "warn" | "muted" {
  const { kind, provider: routed } = status.route;
  const provider = status.providers.find((entry) => entry.id === routed);
  // A managed route whose provider still needs setup is not a working route yet.
  if (kind === "unavailable" || (kind === "managed" && provider && !isProviderReady(provider))) {
    return "warn";
  }
  return kind === "disabled" || kind === "external" ? "muted" : "ok";
}
