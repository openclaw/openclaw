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

type ProfileCompat = { defaultThinkingLevel?: string } | null | undefined;

function profileDefaultSource(compat: ProfileCompat) {
  // SAFETY: Read only the optional private symbol issued or restored by this module.
  return (compat as DefaultOrigin | null | undefined)?.[profileDefaultOrigin];
}

export function hasProfileDefaultOrigin(compat: ProfileCompat): boolean {
  return Boolean(profileDefaultSource(compat));
}

export function isCatalogOnlyProfileDefault(compat: ProfileCompat): boolean {
  return profileDefaultSource(compat)?.scope === "catalog";
}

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

export function prepareProviderManifestModelDefaults(params: {
  pluginId: string;
  origin: string;
  officialProviders?: readonly string[];
  providerCatalogEntry?: string;
  providerDiscoverySource?: string;
  modelCatalog?: ModelCatalog;
}): { modelCatalog?: ModelCatalog; defaults?: PluginManifestModelDefaults } {
  const { modelCatalog, providerCatalogEntry, providerDiscoverySource } = params;
  const bundled = params.origin === "bundled";
  if (
    (!bundled &&
      ((params.origin !== "global" && params.origin !== "config") ||
        !params.officialProviders?.length)) ||
    !modelCatalog?.providers ||
    (providerCatalogEntry === undefined
      ? providerDiscoverySource !== undefined
      : !providerCatalogEntry || !providerDiscoverySource?.trim())
  ) {
    return { modelCatalog };
  }
  const associations: readonly ProfileDefaultSource[] = PROVIDER_MANIFEST_MODEL_DEFAULTS;
  const selected = associations.filter((entry) => {
    if (
      entry.pluginId !== params.pluginId ||
      (bundled || providerCatalogEntry === undefined
        ? entry.providerCatalogEntry
        : entry.packagedProviderCatalogEntry) !== providerCatalogEntry ||
      (!bundled && !params.officialProviders?.includes(entry.provider))
    ) {
      return false;
    }
    const models = modelCatalog.providers?.[entry.provider]?.models;
    if (bundled && providerCatalogEntry !== undefined) {
      return models?.some((model) => model.id === entry.model);
    }
    const rows = models?.filter((model) => model.id === entry.model);
    return (
      rows?.length === 1 && rows[0]?.compat?.defaultThinkingLevel === entry.defaultThinkingLevel
    );
  });
  if (selected.length === 0) {
    return { modelCatalog };
  }
  const providers = { ...modelCatalog.providers };
  const defaults: Record<string, ProviderManifestModelDefaults> = {};
  for (const provider of new Set(selected.map((entry) => entry.provider))) {
    const catalog = providers[provider];
    if (!catalog) {
      continue;
    }
    const models = selected
      .filter((entry) => entry.provider === provider)
      .map((entry) => {
        const compat = Object.freeze({
          defaultThinkingLevel: entry.defaultThinkingLevel,
          [profileDefaultOrigin]: Object.freeze(
            bundled ? { ...entry } : { ...entry, scope: "catalog" as const },
          ),
        });
        return Object.freeze({ id: entry.model, compat });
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
        Object.assign(projected.compat!, {
          [profileDefaultOrigin]: owned.compat[profileDefaultOrigin],
        });
        return projected;
      }),
    };
  }
  return {
    modelCatalog: { ...modelCatalog, providers },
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

export function captureProfileDefaultSources(
  targets: readonly (ModelCatalogCompatConfig | undefined)[],
): readonly ProfileDefaultSource[] {
  return Object.freeze([
    ...new Set(
      targets.flatMap((target) => {
        const source = profileDefaultSource(target);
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
    const source = profileDefaultSource(target);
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

export function restoreProfileDefaultBindings(
  sources: readonly ProfileDefaultSource[],
  bindings: readonly ProfileDefaultBinding[],
): void {
  for (const { target, sourceIndex } of bindings) {
    const source = sources[sourceIndex];
    if (!Number.isInteger(sourceIndex) || !source) {
      throw new Error("Unknown profile default source in catalog worker result");
    }
    // SAFETY: Only compare the optional private symbol with the validated captured table entry.
    if ((target as DefaultOrigin)[profileDefaultOrigin] !== source) {
      Object.assign(target, { [profileDefaultOrigin]: Object.freeze(source) });
    }
  }
}
