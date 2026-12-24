import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { resolveNativeModelPrimary, tryResolveDefaultAgentId } from "./agent-scope.js";
import { hasConfiguredProviderModelRef } from "./configured-provider-model.js";
import { DEFAULT_PROVIDER } from "./defaults.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { resolveDefaultModelForAgent } from "./model-selection-config.js";
import { buildModelAliasIndex, resolveModelRefFromString } from "./model-selection-shared.js";
import type { PreparedOperatorModelPolicy } from "./operator-model-policy.types.js";
import { readUtilityModelSetting } from "./utility-model-setting.js";

type UtilityModelDisabledReason = "config" | "role-policy" | "not-offered";
export type UtilityModelSelection =
  | { modelRef: string; source: "config" | "provider-default" }
  | { disabled: UtilityModelDisabledReason };
type RolePolicy = Pick<PreparedOperatorModelPolicy, "allows">;

type OfferedModels = {
  entries: readonly (Pick<
    ModelCatalogEntry,
    "provider" | "id" | "inference" | "contextCapacitySource" | "status"
  > & { available?: boolean })[];
} & Pick<ModelCatalogSnapshot, "authoritative" | "providerOutcomes">;

export type AutomaticUtilityModelParams = {
  cfg: OpenClawConfig;
  primaryProvider: string;
  primaryModelRef?: string;
  primaryModelId?: string;
  agentId?: string;
  catalog?: OfferedModels;
  metadataSnapshot?: Pick<PluginMetadataSnapshot, "plugins">;
  readCatalog?: () => OfferedModels | undefined;
  modelPolicy?: RolePolicy;
};

export type UtilityModelSelectionParams = {
  cfg: OpenClawConfig;
  agentId: string;
  primaryProvider?: string;
  primaryModelRef?: string;
  primaryModelId?: string;
  catalog?: OfferedModels;
  metadataSnapshot?: Pick<PluginMetadataSnapshot, "plugins">;
  readCatalog?: () => OfferedModels | undefined;
  modelPolicy?: RolePolicy;
};

function isUtilityModelOffered(
  catalog: OfferedModels | undefined,
  provider: string,
  id: string,
  profileId?: string,
) {
  if (!catalog || catalog.authoritative === false) {
    return undefined;
  }
  try {
    const outcomes = catalog.providerOutcomes?.filter(
      (outcome) =>
        normalizeProviderId(outcome.provider) === provider &&
        (!profileId || outcome.profileId === profileId),
    );
    if (outcomes?.some((outcome) => outcome.status !== "ready")) {
      return undefined;
    }
    let hasListing = true;
    if (profileId) {
      const scoped = outcomes;
      if (!scoped?.length) {
        return undefined;
      }
      const listings = scoped
        .map((outcome) => outcome.listedModelIds ?? outcome.modelIdCatalog?.modelIds)
        .filter((ids) => ids !== undefined);
      hasListing = listings.length > 0;
      if (hasListing && !listings.some((ids) => ids.includes(id))) {
        return false;
      }
    }
    const rows = catalog.entries.filter(
      (entry) => normalizeProviderId(entry.provider) === provider,
    );
    if (
      !rows.length &&
      !catalog.providerOutcomes?.some(
        (outcome) =>
          normalizeProviderId(outcome.provider) === provider && outcome.status === "ready",
      )
    ) {
      return undefined;
    }
    const offered = rows.some(
      (entry) =>
        entry.id === id &&
        entry.available !== false &&
        entry.inference?.chat !== false &&
        entry.contextCapacitySource !== "unaccepted-starter" &&
        entry.status !== "disabled" &&
        entry.status !== "deprecated",
    );
    return offered && !hasListing ? undefined : offered;
  } catch {
    return undefined;
  }
}

export function resolveAutomaticUtilityModel(
  params: AutomaticUtilityModelParams,
):
  | { modelRef: string; source: "declared" | "fallback" | "primary" }
  | { disabled: UtilityModelDisabledReason } {
  const provider = normalizeProviderId(params.primaryProvider);
  if (!provider) {
    return { disabled: "config" };
  }
  const refused = (ref: { provider: string; model: string }) =>
    params.modelPolicy?.allows(ref) === false;
  let roleRefused = false;
  const snapshot =
    params.metadataSnapshot ??
    getCurrentPluginMetadataSnapshot({
      config: params.cfg,
      allowWorkspaceScopedSnapshot: true,
    });
  const primary = params.primaryModelRef
    ? splitTrailingAuthProfile(params.primaryModelRef)
    : undefined;
  const primaryModelId =
    params.primaryModelId?.trim() ||
    (primary?.model.toLowerCase().startsWith(provider + "/")
      ? primary.model.slice(provider.length + 1)
      : undefined);
  const withProfile = (modelId: string) =>
    provider + "/" + modelId + (primary?.profile ? "@" + primary.profile : "");
  let declaredModelId: string | undefined;
  let routed = false;
  for (const plugin of snapshot?.plugins ?? []) {
    const declared = plugin.modelCatalog?.providers?.[provider];
    declaredModelId = declared?.defaultUtilityModel?.trim();
    if (declaredModelId) {
      break;
    }
    if (declared?.defaultUtilityModels) {
      routed = true;
      const vendor = primaryModelId?.includes("/")
        ? primaryModelId.slice(0, primaryModelId.indexOf("/")).toLowerCase()
        : undefined;
      declaredModelId = vendor ? declared.defaultUtilityModels[vendor]?.trim() : undefined;
      break;
    }
  }
  const catalog = params.catalog ?? params.readCatalog?.();
  const declaredRef = declaredModelId ? withProfile(declaredModelId) : undefined;
  const offered = declaredModelId
    ? isUtilityModelOffered(
        catalog,
        provider,
        declaredModelId,
        routed ? undefined : primary?.profile,
      )
    : undefined;
  const declaredForPolicy =
    declaredModelId && params.modelPolicy
      ? resolveUtilityRefs({
          cfg: params.cfg,
          agentId: params.agentId,
          raws: [`${provider}/${declaredModelId}`],
          plugins: snapshot?.plugins,
          providerFallback: provider,
        })[0]?.resolved?.ref
      : undefined;
  if (declaredForPolicy && refused(declaredForPolicy)) {
    roleRefused = true;
  } else if (declaredRef && (routed ? offered === true : offered !== false)) {
    return { modelRef: declaredRef, source: "declared" };
  }
  const setting = readUtilityModelSetting(params.cfg, params.agentId);
  const fallbacks = setting.kind === "disabled" ? [] : setting.fallbacks;
  if (fallbacks.length) {
    for (const { raw, split: ref, resolved } of resolveUtilityRefs({
      cfg: params.cfg,
      agentId: params.agentId,
      raws: fallbacks,
      plugins: snapshot?.plugins,
      providerFallback: provider,
    })) {
      if (!resolved) {
        continue;
      }
      const fallbackProvider = normalizeProviderId(resolved.ref.provider);
      const profile = ref.profile || (fallbackProvider === provider ? primary?.profile : undefined);
      if (refused({ provider: fallbackProvider, model: resolved.ref.model })) {
        roleRefused = true;
        continue;
      }
      if (isUtilityModelOffered(catalog, fallbackProvider, resolved.ref.model, profile) === false) {
        continue;
      }
      return {
        modelRef: profile && !ref.profile ? ref.model + "@" + profile : raw.trim(),
        source: "fallback",
      };
    }
  }
  if (roleRefused) {
    return { disabled: "role-policy" };
  }
  const agentId = params.agentId ?? tryResolveDefaultAgentId(params.cfg);
  const sessionProviderDiffers =
    agentId &&
    primary &&
    provider !==
      normalizeProviderId(
        resolveDefaultModelForAgent({
          cfg: params.cfg,
          agentId,
          manifestPlugins: snapshot?.plugins,
        })?.provider ?? "",
      );
  if (
    !routed &&
    primaryModelId &&
    (declaredRef || sessionProviderDiffers) &&
    !snapshot?.plugins.some(
      (plugin) => plugin.providerRequest?.providers?.[provider]?.family === "openrouter",
    ) &&
    isUtilityModelOffered(catalog, provider, primaryModelId, primary?.profile) === true
  ) {
    return refused({ provider, model: primaryModelId })
      ? { disabled: "role-policy" }
      : {
          modelRef: params.primaryModelRef?.trim() || withProfile(primaryModelId),
          source: "primary",
        };
  }
  return { disabled: "not-offered" };
}

function resolveUtilityRefs(params: {
  cfg: OpenClawConfig;
  agentId?: string;
  raws: readonly string[];
  plugins: Pick<PluginMetadataSnapshot, "plugins">["plugins"] | undefined;
  providerFallback: string;
}) {
  const defaultProvider =
    resolveDefaultModelForAgent({
      cfg: params.cfg,
      agentId: params.agentId,
      allowPluginNormalization: false,
      manifestPlugins: params.plugins,
    })?.provider ?? params.providerFallback;
  const aliasIndex = buildModelAliasIndex({
    cfg: params.cfg,
    agentId: params.agentId,
    defaultProvider,
    manifestPlugins: params.plugins,
  });
  return params.raws.map((raw) => {
    const split = splitTrailingAuthProfile(raw.trim());
    const resolved = resolveModelRefFromString({
      cfg: params.cfg,
      agentId: params.agentId,
      raw: split.model,
      defaultProvider,
      aliasIndex,
      manifestPlugins: params.plugins,
    });
    return { raw, split, resolved };
  });
}

export function utilitySelectionInputs(
  cfg: OpenClawConfig,
  agentId: string | undefined,
  setting: ReturnType<typeof readUtilityModelSetting>,
  providerFallback: string,
) {
  if (setting.kind === "disabled" || !setting.fallbacks.length) {
    return undefined;
  }
  const explicit = setting.kind === "explicit";
  const refs = resolveUtilityRefs({
    cfg,
    agentId,
    providerFallback,
    plugins: undefined,
    raws: explicit ? [setting.modelRef, ...setting.fallbacks] : setting.fallbacks,
  });
  const keys = new Set(
    refs.map(({ resolved, split }) => {
      if (!resolved) {
        return undefined;
      }
      const key = buildModelCatalogRef(resolved.ref.provider, resolved.ref.model);
      return explicit ? key : JSON.stringify([key, split.profile]);
    }),
  );
  return explicit ? keys : [...keys];
}

export function declaredUtilityTargets(
  cfg: OpenClawConfig,
  ids: readonly (string | undefined)[],
  plugins: PluginMetadataSnapshot["plugins"] | undefined,
) {
  const automatic = ids.filter((id) => readUtilityModelSetting(cfg, id).kind === "auto");
  if (!automatic.length) {
    return [];
  }
  const targets = [];
  for (const plugin of plugins ?? []) {
    for (const [provider, declaration] of Object.entries(plugin.modelCatalog?.providers ?? {})) {
      const raws = [
        declaration.defaultUtilityModel,
        ...Object.values(declaration.defaultUtilityModels ?? {}),
      ]
        .flatMap((id) => (id?.trim() ? [`${provider}/${id.trim()}`] : []))
        .filter((raw) => !hasConfiguredProviderModelRef(cfg, raw, true));
      if (!raws.length) {
        continue;
      }
      for (const agentId of automatic) {
        const refs = resolveUtilityRefs({
          cfg,
          agentId,
          raws,
          plugins,
          providerFallback: provider,
        });
        targets.push(refs.map(({ resolved }) => resolved?.ref));
      }
    }
  }
  return targets;
}

export function selectUtilityModel(params: UtilityModelSelectionParams): UtilityModelSelection {
  const setting = readUtilityModelSetting(params.cfg, params.agentId);
  if (setting.kind === "disabled") {
    return { disabled: "config" };
  }
  if (setting.kind === "explicit") {
    const policy = params.modelPolicy;
    if (!policy) {
      return { modelRef: setting.modelRef, source: "config" };
    }
    const runnable = resolveUtilityRefs({
      cfg: params.cfg,
      agentId: params.agentId,
      raws: [setting.modelRef, ...setting.fallbacks],
      plugins: (
        params.metadataSnapshot ??
        getCurrentPluginMetadataSnapshot({ config: params.cfg, allowWorkspaceScopedSnapshot: true })
      )?.plugins,
      providerFallback: DEFAULT_PROVIDER,
    }).some(({ resolved }) => !resolved || policy.allows(resolved.ref));
    return runnable
      ? { modelRef: setting.modelRef, source: "config" }
      : { disabled: "role-policy" };
  }
  const primary = params.primaryProvider?.trim()
    ? { provider: params.primaryProvider.trim(), model: params.primaryModelId }
    : resolveDefaultModelForAgent({
        cfg: params.cfg,
        agentId: params.agentId,
        manifestPlugins: params.metadataSnapshot?.plugins,
      });
  if (!primary) {
    return { disabled: "config" };
  }
  const automatic = resolveAutomaticUtilityModel({
    cfg: params.cfg,
    agentId: params.agentId,
    primaryProvider: primary.provider,
    primaryModelRef:
      params.primaryModelRef?.trim() || resolveNativeModelPrimary(params.cfg, params.agentId),
    primaryModelId: primary.model,
    catalog: params.catalog,
    readCatalog: params.readCatalog,
    metadataSnapshot: params.metadataSnapshot,
    modelPolicy: params.modelPolicy,
  });
  return "modelRef" in automatic
    ? {
        modelRef: automatic.modelRef,
        source: automatic.source === "fallback" ? "config" : "provider-default",
      }
    : automatic;
}
