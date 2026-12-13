import type { PluginRegistry } from "../plugins/registry-types.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";

type CatalogAcquisitionScope = {
  providers: readonly string[] | undefined;
  nativeProviders: readonly string[] | undefined;
  refresh: boolean;
  requireNativeProviderOwnership: boolean;
};

export type PendingCatalogAcquisition = CatalogAcquisitionScope & {
  promise: Promise<ModelCatalogSnapshot>;
};

function covers(held: readonly string[] | undefined, requested: readonly string[] | undefined) {
  return (
    held === undefined || (requested !== undefined && requested.every((id) => held.includes(id)))
  );
}

export function coversCatalogAcquisition(
  held: CatalogAcquisitionScope,
  scope: CatalogAcquisitionScope,
) {
  // A warm ordinary acquisition cannot satisfy an explicit refresh or a different replay mode.
  return (
    covers(held.providers, scope.providers) &&
    covers(held.nativeProviders, scope.nativeProviders) &&
    (!scope.refresh || held.refresh) &&
    held.requireNativeProviderOwnership === scope.requireNativeProviderOwnership
  );
}

export function pendingNativeRefresh(
  pending: PendingCatalogAcquisition | undefined,
  registry: Pick<PluginRegistry, "agentHarnesses"> | undefined,
  normalizeProvider: (provider: string) => string,
) {
  // The admitted acquisition owns its demand even while another native lookup is running.
  return pending?.refresh
    ? pending.nativeProviders?.filter((provider) =>
        registry?.agentHarnesses.some(
          ({ harness }) =>
            harness.loadModelCatalog &&
            harness.modelCatalogProviderIds?.some((id) => normalizeProvider(id) === provider),
        ),
      )
    : undefined;
}
