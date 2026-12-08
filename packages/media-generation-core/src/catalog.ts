import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";

export type MediaGenerationCatalogKind =
  | "image_generation"
  | "video_generation"
  | "music_generation";

export type MediaGenerationCatalogSource = "static" | "live" | "cache" | "configured";

export type MediaGenerationCatalogEntry<TCapabilities = unknown> = {
  kind: MediaGenerationCatalogKind;
  provider: string;
  model: string;
  label?: string;
  source: MediaGenerationCatalogSource;
  default?: boolean;
  configured?: boolean;
  capabilities?: TCapabilities;
  modes?: readonly string[];
  authEnvVars?: readonly string[];
  docsPath?: string;
  fetchedAt?: number;
  expiresAt?: number;
  warnings?: readonly string[];
};

/** Static catalog metadata that overrides provider defaults for one model. */
export type MediaGenerationCatalogModelEntry<TCapabilities = unknown> = {
  label?: string;
  capabilities?: TCapabilities;
  modes?: readonly string[];
};

/** Provider metadata used to synthesize static media generation catalog entries. */
export type MediaGenerationCatalogProvider<TCapabilities = unknown> = {
  id: string;
  aliases?: readonly string[];
  label?: string;
  defaultModel?: string;
  models?: readonly string[];
  capabilities: TCapabilities;
  capabilitiesByModel?: Readonly<Record<string, TCapabilities>>;
  catalogByModel?: Readonly<Record<string, MediaGenerationCatalogModelEntry<TCapabilities>>>;
};

export function synthesizeMediaGenerationCatalogEntries<TCapabilities>(params: {
  kind: MediaGenerationCatalogKind;
  provider: MediaGenerationCatalogProvider<TCapabilities>;
  modes?: readonly string[];
  modesFromCapabilities?: (capabilities: TCapabilities) => readonly string[];
}): Array<MediaGenerationCatalogEntry<TCapabilities>> {
  const defaultModel = normalizeOptionalString(params.provider.defaultModel);
  return listMediaGenerationProviderModels(params.provider).map((model) => {
    const modelCatalogEntry =
      params.provider.catalogByModel && Object.hasOwn(params.provider.catalogByModel, model)
        ? params.provider.catalogByModel[model]
        : undefined;
    const modelCapabilitiesOverride =
      params.provider.capabilitiesByModel &&
      Object.hasOwn(params.provider.capabilitiesByModel, model)
        ? params.provider.capabilitiesByModel[model]
        : undefined;
    const entry: MediaGenerationCatalogEntry<TCapabilities> = {
      kind: params.kind,
      provider: params.provider.id,
      model,
      source: "static",
      capabilities:
        modelCatalogEntry?.capabilities ??
        modelCapabilitiesOverride ??
        params.provider.capabilities,
    };
    const label = modelCatalogEntry?.label || params.provider.label;
    if (label) {
      entry.label = label;
    }
    if (model === defaultModel) {
      entry.default = true;
    }
    const modes =
      modelCatalogEntry?.modes ??
      (modelCatalogEntry?.capabilities == null
        ? undefined
        : params.modesFromCapabilities?.(modelCatalogEntry.capabilities)) ??
      params.modes;
    if (modes) {
      entry.modes = modes;
    }
    return entry;
  });
}

/** Return unique model ids exposed by a media generation provider. */
export function listMediaGenerationProviderModels(provider: {
  defaultModel?: string;
  models?: readonly string[];
}): string[] {
  return normalizeUniqueTrimmedStringList([provider.defaultModel, ...(provider.models ?? [])]);
}
