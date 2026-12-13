import { buildModelCatalogMergeKey } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveConfiguredModelEntries } from "../../agents/configured-model-entries.js";
import { isAgentHarnessProvider } from "../../agents/model-selection-cli.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { planEffectiveModelCatalogRows } from "../../model-catalog/index.js";
import { loadManifestMetadataSnapshot } from "../../plugins/manifest-contract-eligibility.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { getProviderRegistryIndex } from "../../plugins/provider-registry-index.js";
import { getPluginRuntimeGenerationRegistry } from "../../plugins/runtime/generation-state.js";
import { createModelCatalogProviderAliasCanonicalizer } from "./provider-aliases.js";

type ModelReferenceInspection = {
  ref: string;
  provider: string;
  model: string;
  /**
   * `uncatalogued-provider`: the provider is installed or configured but
   * contributes no conversational catalog rows to compare against (no chat seed rows and
   * no `models.providers.<id>.models`), so membership cannot be judged offline.
   */
  status:
    | "known"
    | "unknown-model"
    | "uncatalogued-provider"
    | "unknown-provider"
    | "unverified-provider";
};

type ModelReferenceInspectionParams = {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  metadataSnapshot?: PluginMetadataSnapshot;
  workspaceDir?: string;
  providerRegistryAvailable?: boolean;
};

function createModelReferenceInspector(params: ModelReferenceInspectionParams) {
  const snapshot =
    params.metadataSnapshot ??
    loadManifestMetadataSnapshot({
      config: params.cfg,
      env: params.env ?? process.env,
      ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
    });
  const runtimeRegistry = getPluginRuntimeGenerationRegistry();
  const knownProviders = new Set(
    [
      ...(runtimeRegistry ? getProviderRegistryIndex(runtimeRegistry.providers).refs.keys() : []),
      ...snapshot.owners.providers.keys(),
      ...snapshot.owners.modelCatalogProviders.keys(),
      ...snapshot.owners.cliBackends.keys(),
      ...Object.keys(params.cfg.models?.providers ?? {}),
    ]
      .map(normalizeProviderId)
      .filter(Boolean),
  );
  const knownModels = new Set<string>();
  const cataloguedProviders = new Set<string>();
  for (const row of planEffectiveModelCatalogRows({
    registry: snapshot.manifestRegistry,
    config: params.cfg,
  }).rows) {
    // Decision-only declarations do not describe the provider's conversational catalog.
    if (row.inference?.chat === false) {
      continue;
    }
    knownModels.add(row.mergeKey);
    cataloguedProviders.add(normalizeProviderId(row.provider));
  }
  for (const [provider, providerConfig] of Object.entries(params.cfg.models?.providers ?? {})) {
    for (const model of providerConfig.models ?? []) {
      knownModels.add(buildModelCatalogMergeKey(provider, model.id));
      cataloguedProviders.add(normalizeProviderId(provider));
    }
  }
  const inspect = (candidate: { provider: string; model: string }): ModelReferenceInspection => {
    const provider = normalizeProviderId(candidate.provider);
    const model = candidate.model.trim();
    const ref = `${provider}/${model}`;
    if (
      !knownProviders.has(provider) &&
      !isAgentHarnessProvider(provider, params.cfg, snapshot, params.env)
    ) {
      const unavailable =
        params.providerRegistryAvailable === false || snapshot.plugins.length === 0;
      return {
        ref,
        provider,
        model,
        status: unavailable ? "unverified-provider" : "unknown-provider",
      };
    }
    if (knownModels.has(buildModelCatalogMergeKey(provider, model))) {
      return { ref, provider, model, status: "known" };
    }
    // A provider with zero conversational rows (runtime-discovered catalogs such as
    // OpenRouter) gives the membership check nothing to compare against, so an
    // unlisted id there is not evidence of a typo.
    const status = cataloguedProviders.has(provider) ? "unknown-model" : "uncatalogued-provider";
    return { ref, provider, model, status };
  };
  return { inspect, snapshot };
}

/** Classifies a resolved model ref without loading provider runtimes or making network calls. */
export function inspectModelReference(
  params: ModelReferenceInspectionParams & { ref: { provider: string; model: string } },
): ModelReferenceInspection {
  return createModelReferenceInspector(params).inspect(params.ref);
}

/** Inspects every default/fallback/image/configured model entry for Doctor. */
export function inspectConfiguredModelReferences(
  params: ModelReferenceInspectionParams,
): Array<ModelReferenceInspection & { active: boolean }> {
  const { inspect, snapshot } = createModelReferenceInspector(params);
  const canonicalizer = createModelCatalogProviderAliasCanonicalizer({
    cfg: params.cfg,
    metadataSnapshot: snapshot,
  });
  // `inspect` returns a fresh object per call, so tagging it in place avoids a
  // per-entry spread copy without sharing state between entries.
  return resolveConfiguredModelEntries({
    cfg: params.cfg,
    allowPluginNormalization: false,
    canonicalizeRef: canonicalizer.ref,
  }).entries.map((entry) =>
    Object.assign(inspect(entry.ref), {
      active: [...entry.tags].some((tag) => tag !== "configured"),
    }),
  );
}
