import type {
  ModelCatalog,
  ModelCatalogCompatConfig,
} from "@openclaw/model-catalog-core/model-catalog-types";
import { ownsThinkingProfile } from "@openclaw/model-catalog-core/model-catalog-types";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { projectModelProfileDefaultValue } from "./provider-manifest-defaults-values.js";
import { PROVIDER_MANIFEST_MODEL_DEFAULTS } from "./provider-manifest-defaults.generated.js";
import type {
  PluginManifestModelDefaults,
  ProfileDefaultBinding,
  ProfileDefaultSource,
  ProviderManifestModelDefaults,
} from "./provider-manifest-defaults.types.js";

const profileDefaultOrigin = Symbol("profileDefaultOrigin");
const manifestDefaults = Symbol("manifestDefaults");
type DefaultOrigin = { [profileDefaultOrigin]?: ProfileDefaultSource };
type DefaultsCarrier = { [manifestDefaults]?: PluginManifestModelDefaults };

/** Whether the current compat object retains its admitted profile-default source. */
export function hasProfileDefaultOrigin(
  compat: { defaultThinkingLevel?: string } | null | undefined,
): boolean {
  // SAFETY: Read only the optional private symbol issued or restored by this module.
  return Boolean((compat as DefaultOrigin | null | undefined)?.[profileDefaultOrigin]);
}

/** Preserve only the winning scalar's origin, including when another source deletes it. */
export function copyProfileDefaultOrigin<T extends ModelCatalogCompatConfig | undefined>(
  target: T,
  source: ModelCatalogCompatConfig | undefined,
): T {
  if (!target) {
    return target;
  }
  const origin =
    target.defaultThinkingLevel !== undefined &&
    source?.defaultThinkingLevel !== undefined &&
    // SAFETY: Read only the optional private symbol; ordinary compat objects have no origin.
    (source as DefaultOrigin | undefined)?.[profileDefaultOrigin];
  // SAFETY: The optional private symbol is minted here or restored from a captured source table.
  if ((target as DefaultOrigin)[profileDefaultOrigin] === (origin || undefined)) {
    return target;
  }
  // SAFETY: Destructuring removes only the private symbol and preserves every field of T.
  const { [profileDefaultOrigin]: _origin, ...values } = target as T & DefaultOrigin;
  // SAFETY: Only the private origin property changes; all fields in T retain their values.
  return (origin ? { ...values, [profileDefaultOrigin]: origin } : values) as T;
}

/** Prepare only generated associations for a bundled manifest's admitted catalog entry. */
export function prepareProviderManifestModelDefaults(params: {
  pluginId: string;
  origin: string;
  providerCatalogEntry?: string;
  providerDiscoverySource?: string;
  modelCatalog?: ModelCatalog;
}): { modelCatalog?: ModelCatalog; defaults?: PluginManifestModelDefaults } {
  const associations: readonly ProfileDefaultSource[] = PROVIDER_MANIFEST_MODEL_DEFAULTS;
  const selected =
    params.origin === "bundled" && params.providerDiscoverySource
      ? associations.filter(
          (entry) =>
            entry.pluginId === params.pluginId &&
            entry.providerCatalogEntry === params.providerCatalogEntry,
        )
      : [];
  if (selected.length === 0 || !params.modelCatalog) {
    return { modelCatalog: params.modelCatalog };
  }
  const providers = { ...params.modelCatalog.providers };
  const defaults: Record<string, ProviderManifestModelDefaults> = {};
  for (const provider of new Set(selected.map((entry) => entry.provider))) {
    const catalog = providers[provider];
    if (!catalog) {
      continue;
    }
    const models = selected
      .filter((entry) => entry.provider === provider)
      .flatMap((entry) => {
        if (!catalog.models.some((model) => model.id === entry.model)) {
          return [];
        }
        const compat = Object.freeze({
          defaultThinkingLevel: entry.defaultThinkingLevel,
          [profileDefaultOrigin]: Object.freeze({ ...entry }),
        });
        return [Object.freeze({ id: entry.model, compat })];
      });
    defaults[provider] = Object.freeze({ models: Object.freeze(models) });
    providers[provider] = {
      ...catalog,
      models: catalog.models.map((model) => {
        const owned = models.find((entry) => entry.id === model.id);
        if (!owned) {
          return model;
        }
        const projected = projectModelProfileDefaultValue(model, owned.compat.defaultThinkingLevel);
        // The projection owns both copies, so attaching provenance cannot mutate the manifest.
        Object.assign(projected.compat!, {
          [profileDefaultOrigin]: owned.compat[profileDefaultOrigin],
        });
        return projected;
      }),
    };
  }
  return {
    modelCatalog: { ...params.modelCatalog, providers },
    defaults: Object.freeze(defaults),
  };
}

export function bindProviderManifestModelDefaults<T extends { id: string }>(
  provider: T,
  defaults: PluginManifestModelDefaults | undefined,
): T {
  return defaults ? Object.assign({}, provider, { [manifestDefaults]: defaults }) : provider;
}

export function readProviderManifestModelDefaults(provider: {
  id: string;
}): ProviderManifestModelDefaults | undefined {
  // SAFETY: Only bindProviderManifestModelDefaults attaches this optional private symbol.
  return (provider as DefaultsCarrier)[manifestDefaults]?.[normalizeProviderId(provider.id)];
}

/** Explicit profiles and effort declarations own their default, even when the scalar is unchanged. */
export function mergeProfileDefaultOrigin<T extends ModelCatalogCompatConfig | undefined>(
  target: T,
  base: ModelCatalogCompatConfig | undefined,
  override: ModelCatalogCompatConfig | undefined,
): T {
  const overridesDefault =
    ownsThinkingProfile(override) ||
    override?.supportedReasoningEfforts !== undefined ||
    override?.supportsReasoningEffort !== undefined ||
    override?.reasoningEffortMap !== undefined;
  return copyProfileDefaultOrigin(target, overridesDefault ? override : base);
}

/** Normalization may rebuild compat; reattach only the exact, unambiguous input row's origin. */
export function copyProfileDefaultOrigins<
  T extends { id: string; compat?: ModelCatalogCompatConfig },
>(rows: T[], sources: readonly { id: string; compat?: ModelCatalogCompatConfig }[]): T[] {
  const byId = new Map<string, ModelCatalogCompatConfig | undefined>();
  for (const source of sources) {
    byId.set(source.id, byId.has(source.id) ? undefined : source.compat);
  }
  return rows.map((row) => {
    const compat = copyProfileDefaultOrigin(row.compat, byId.get(row.id));
    return compat === row.compat ? row : { ...row, compat };
  });
}

/** Capture only issued origin objects; values and model identifiers never establish provenance. */
export function captureProfileDefaultSources(
  targets: readonly (ModelCatalogCompatConfig | undefined)[],
): readonly ProfileDefaultSource[] {
  return Object.freeze([
    ...new Set(
      targets.flatMap((target) => {
        // SAFETY: Read only the optional private symbol; absence produces no captured source.
        const source = (target as DefaultOrigin | undefined)?.[profileDefaultOrigin];
        return source ? [source] : [];
      }),
    ),
  ]);
}

export function captureProfileDefaultBindings(
  targets: readonly (ModelCatalogCompatConfig | undefined)[],
  sources: readonly ProfileDefaultSource[],
): readonly ProfileDefaultBinding[] {
  const indices = new Map(sources.map((source, index) => [source, index]));
  return [...new Set(targets)].flatMap((target) => {
    // SAFETY: Read only the optional private symbol, then require its exact captured identity.
    const source = (target as DefaultOrigin | undefined)?.[profileDefaultOrigin];
    if (!source || !target) {
      return [];
    }
    const sourceIndex = indices.get(source);
    if (sourceIndex === undefined) {
      throw new Error("Profile default source is outside the captured catalog generation");
    }
    return [{ target, sourceIndex }];
  });
}

/** Trusted worker envelopes preserve target references; only the captured table can restore origin. */
export function restoreProfileDefaultBindings(
  sources: readonly ProfileDefaultSource[],
  bindings: readonly ProfileDefaultBinding[],
): void {
  for (const { target, sourceIndex } of bindings) {
    const source = sources[sourceIndex];
    if (!Number.isInteger(sourceIndex) || !source) {
      throw new Error("Unknown profile default source in catalog worker result");
    }
    // Metadata and configured rows can share a target already restored and frozen by metadata.
    // SAFETY: Only compare the optional private symbol with the validated captured table entry.
    if ((target as DefaultOrigin)[profileDefaultOrigin] !== source) {
      Object.assign(target, { [profileDefaultOrigin]: Object.freeze(source) });
    }
  }
}
