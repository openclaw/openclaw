import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeMediaProviderId } from "../../packages/media-understanding-common/src/provider-id.js";
import { resolveAgentModelPrimaryValue } from "../config/model-input.js";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderEntry,
} from "../config/model-provider-config.js";
import type { ModelApi } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolveConfiguredMediaEntryCapabilities,
  resolveEffectiveMediaEntryCapabilities,
} from "../media-understanding/entry-capabilities.js";
import { supportsImageRequestEndpoint } from "../media-understanding/image-request-endpoint.js";
import { loadManifestMetadataSnapshot } from "../plugins/manifest-contract-eligibility.js";
import {
  createProviderModelRoutesResolver,
  resolveProviderModelPolicySurface,
} from "../plugins/provider-model-routes.js";
import {
  resolveAgentEntry,
  resolveNativeModelPrimary,
  toAgentEntriesRecord,
} from "./agent-scope-config.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { DEFAULT_PROVIDER } from "./defaults.js";
import { resolveProviderEntryApiKeyProfileReference } from "./model-auth-provider-config.js";
import { modelTransportRoutesPhysicallyMatch } from "./model-compat-catalog.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import {
  buildModelAliasIndex,
  resolveConfiguredModelRef,
  resolveHooksGmailModel,
  resolveModelRefFromString,
  resolvePreparedModelFallbackInputs,
} from "./model-selection-resolve.js";
import { resolveProviderIdForAuth } from "./provider-auth-aliases.js";
import { readUtilityModelSetting } from "./utility-model-setting.js";

type ProfileEndpoint = {
  provider: string;
  model?: string;
  api?: ModelApi;
  baseUrl?: string;
  resolvedBaseUrl?: string;
};

export async function createMediaEndpointProfileResolver(params: {
  cfg: OpenClawConfig;
  store: AuthProfileStore;
  agentId?: string;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<((target: ProfileEndpoint) => string[]) | undefined> {
  const { cfg, store, workspaceDir, env = process.env } = params;
  const entries = (cfg.tools?.media?.models ?? []).filter(
    (entry) =>
      (entry.type ?? (entry.command ? "cli" : "provider")) === "provider" &&
      normalizeOptionalString(entry.profile),
  );
  if (!entries.length) {
    return undefined;
  }
  const metadata = loadManifestMetadataSnapshot({ config: cfg, workspaceDir, env });
  const agentEntry = params.agentId ? resolveAgentEntry(cfg, params.agentId) : undefined;
  const aliasConfig = params.agentId
    ? cfg
    : { ...cfg, agents: { defaults: cfg.agents?.defaults, entries: {} } };
  const defaultRef = resolveConfiguredModelRef({
    cfg: aliasConfig,
    agentId: params.agentId,
    defaultProvider: DEFAULT_PROVIDER,
    allowPluginNormalization: false,
    manifestPlugins: metadata,
  });
  const primary = params.agentId
    ? resolveNativeModelPrimary(cfg, params.agentId)
    : resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model);
  const fallbacks = resolvePreparedModelFallbackInputs(cfg, params.agentId).fallbacksOverride;
  const utility = readUtilityModelSetting(cfg, params.agentId);
  const reviewer =
    cfg.tools?.exec?.reviewer || agentEntry?.tools?.exec?.reviewer
      ? (await import("./bash-tools.exec-support.js")).resolveExecReviewerDefaults({
          defaults: { config: cfg },
          agentId: params.agentId,
        })
      : undefined;
  const hookRefs =
    cfg.hooks?.enabled && params.agentId
      ? (await import("../gateway/hooks-mapping.js")).collectHookModelProfileRefs(
          cfg,
          params.agentId,
        )
      : [];
  const pinConfig: OpenClawConfig = {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...cfg.agents?.defaults,
        model: { fallbacks },
        imageModel: undefined,
        pdfModel: undefined,
        utilityModel:
          utility.kind === "disabled"
            ? undefined
            : {
                ...(utility.kind === "explicit" ? { primary: utility.modelRef } : {}),
                fallbacks: utility.fallbacks,
              },
        subagents: undefined,
      },
      entries: toAgentEntriesRecord(
        agentEntry
          ? [
              {
                ...agentEntry,
                model: undefined,
                utilityModel: undefined,
                subagents: undefined,
                tools: undefined,
                tts: undefined,
              },
            ]
          : [],
      ),
    },
    tools: {
      ...cfg.tools,
      exec: {
        ...cfg.tools?.exec,
        reviewer: reviewer
          ? {
              ...reviewer,
              model: normalizeOptionalString(resolveAgentModelPrimaryValue(reviewer.model)),
            }
          : undefined,
      },
    },
    tts: undefined,
    channels: undefined,
    hooks: undefined,
  };
  const selection = {
    cfg: aliasConfig,
    agentId: params.agentId,
    defaultProvider: defaultRef?.provider ?? DEFAULT_PROVIDER,
    allowPluginNormalization: false,
  };
  const aliasIndex = buildModelAliasIndex(selection);
  const refs = collectConfiguredModelRefs(pinConfig, { includeChannelModelOverrides: false })
    .filter((ref) => ref.kind === "selector" && !ref.capability)
    .map((ref) => ref.value);
  const channelRefs = collectConfiguredModelRefs(
    { channels: cfg.channels },
    {
      includeChannelModelOverrides: false,
    },
  ).filter((ref) => splitTrailingAuthProfile(ref.value).profile);
  if (params.agentId && channelRefs.length) {
    const [{ getBundledChannelSetupPlugin }, { listActiveChannelSetupPlugins }] = await Promise.all(
      [import("../channels/plugins/bundled.js"), import("../channels/plugins/setup-registry.js")],
    );
    const active = listActiveChannelSetupPlugins();
    for (const [channel, channelConfig] of Object.entries(cfg.channels ?? {})) {
      if (
        !isRecord(channelConfig) ||
        channelConfig.enabled === false ||
        !channelRefs.some((ref) => ref.path.startsWith(`channels.${channel}.`))
      ) {
        continue;
      }
      const plugin =
        active.find((entry) => entry.id === channel) ?? getBundledChannelSetupPlugin(channel, env);
      for (const accountId of plugin?.config.listAccountIds(cfg) ?? []) {
        refs.push(
          ...(plugin?.config.collectModelProfileRefs?.({
            cfg,
            accountId,
            agentId: params.agentId,
          }) ?? []),
        );
      }
    }
  }
  refs.push(...hookRefs.filter((ref) => ref.source === "mapping").map((ref) => ref.model));
  const primaryProfile = splitTrailingAuthProfile(primary ?? "").profile;
  const pins = [
    ...(primaryProfile && defaultRef ? [{ profileId: primaryProfile, ...defaultRef }] : []),
    ...hookRefs.flatMap((entry) => {
      const profileId =
        entry.source === "gmail" ? splitTrailingAuthProfile(entry.model).profile : undefined;
      const ref = profileId
        ? resolveHooksGmailModel({
            cfg,
            defaultProvider: DEFAULT_PROVIDER,
            manifestPlugins: metadata,
          })
        : null;
      return profileId && ref ? [{ profileId, ...ref }] : [];
    }),
    ...refs.flatMap((raw) => {
      const profileId = splitTrailingAuthProfile(raw).profile;
      const resolved = profileId && resolveModelRefFromString({ ...selection, aliasIndex, raw });
      return profileId && resolved ? [{ profileId, ...resolved.ref }] : [];
    }),
  ];
  const providerRegistry = entries.some((entry) => !resolveConfiguredMediaEntryCapabilities(entry))
    ? (
        await import("../media-understanding/provider-capability-registry.js")
      ).buildMediaUnderstandingCapabilityRegistry(cfg)
    : new Map();
  const authScope = { config: cfg, workspaceDir, env };
  const resolveRoutes = (
    target: ProfileEndpoint,
  ): Array<{ api?: ModelApi | null; baseUrl: string }> => {
    const resolvedBaseUrl = normalizeOptionalString(target.resolvedBaseUrl);
    if (resolvedBaseUrl) {
      return [{ api: target.api, baseUrl: resolvedBaseUrl }];
    }
    const provider = normalizeProviderId(target.provider);
    const owners = metadata.owners.modelCatalogProviders.get(provider) ?? [];
    const catalog =
      owners.length === 1 ? metadata.byPluginId.get(owners[0]!)?.modelCatalog : undefined;
    const alias = findNormalizedProviderValue(catalog?.aliases, provider);
    const manifest = findNormalizedProviderValue(catalog?.providers, alias?.provider ?? provider);
    const manifestModel = target.model
      ? findConfiguredProviderModel(manifest, provider, target.model)
      : undefined;
    const observed = {
      api: target.api ?? manifestModel?.api ?? manifest?.api,
      baseUrl: target.baseUrl ?? manifestModel?.baseUrl ?? alias?.baseUrl ?? manifest?.baseUrl,
    };
    const routes = createProviderModelRoutesResolver({
      provider,
      config: cfg,
      env,
      surface: resolveProviderModelPolicySurface(provider, metadata) ?? null,
    })({ modelId: target.model, observedRoutes: [observed] });
    if (routes?.kind === "routes") {
      return routes.routes.flatMap((route) => {
        const baseUrl = normalizeOptionalString(route.baseUrl);
        return baseUrl ? [{ api: route.api, baseUrl }] : [];
      });
    }
    if (routes?.kind === "incompatible") {
      return [];
    }
    const configured = resolveMergedModelProviderEntry(cfg, provider)?.providerConfig;
    const model = target.model
      ? findConfiguredProviderModel(configured, provider, target.model)
      : undefined;
    const baseUrl = normalizeOptionalString(
      model?.baseUrl ?? configured?.baseUrl ?? observed.baseUrl,
    );
    return baseUrl ? [{ api: model?.api ?? configured?.api ?? observed.api, baseUrl }] : [];
  };
  const sameEndpoint = (left: string, right: string) =>
    modelTransportRoutesPhysicallyMatch({ baseUrl: left }, { baseUrl: right });
  return (target) => {
    const endpoints = resolveRoutes(target).map((route) => route.baseUrl);
    const authProvider = resolveProviderIdForAuth(target.provider, authScope);
    const binding = resolveProviderEntryApiKeyProfileReference({
      cfg,
      provider: target.provider,
      store,
    });
    const here = new Set(binding.kind === "profile" ? [binding.profileId] : []);
    for (const pin of pins) {
      if (
        resolveProviderIdForAuth(pin.provider, authScope) === authProvider &&
        resolveRoutes({
          ...pin,
          ...(normalizeProviderId(pin.provider) === normalizeProviderId(target.provider) &&
          target.resolvedBaseUrl
            ? { baseUrl: target.resolvedBaseUrl }
            : {}),
        }).some((endpoint) =>
          endpoints.some((targetEndpoint) => sameEndpoint(endpoint.baseUrl, targetEndpoint)),
        )
      ) {
        here.add(pin.profileId);
      }
    }
    const elsewhere = new Set<string>();
    for (const entry of entries) {
      const entryProvider = normalizeMediaProviderId(entry.provider ?? "");
      if (resolveProviderIdForAuth(entryProvider, authScope) !== authProvider) {
        continue;
      }
      const profileId = normalizeOptionalString(entry.profile);
      if (!profileId) {
        continue;
      }
      const capabilities = resolveEffectiveMediaEntryCapabilities({ entry, providerRegistry });
      if (!capabilities?.length) {
        here.add(profileId);
        continue;
      }
      for (const capability of capabilities) {
        const override =
          normalizeOptionalString(entry.baseUrl) ??
          normalizeOptionalString(cfg.tools?.media?.[capability]?.baseUrl);
        let mediaEndpoints: string[];
        if (capability === "image") {
          mediaEndpoints = resolveRoutes({ provider: entryProvider, model: entry.model }).map(
            (route) =>
              supportsImageRequestEndpoint(route.api) ? (override ?? route.baseUrl) : route.baseUrl,
          );
        } else {
          const mediaUrl =
            override ??
            normalizeOptionalString(
              resolveMergedModelProviderEntry(cfg, entryProvider)?.providerConfig?.baseUrl,
            );
          mediaEndpoints = mediaUrl ? [mediaUrl] : [];
        }
        const shared =
          !mediaEndpoints.length ||
          mediaEndpoints.some((mediaUrl) =>
            endpoints.some((endpoint) => sameEndpoint(endpoint, mediaUrl)),
          );
        if (shared && cfg.tools?.media?.[capability]?.enabled === false) {
          continue;
        }
        (shared ? here : elsewhere).add(profileId);
      }
    }
    return [...elsewhere].filter((profileId) => !here.has(profileId));
  };
}
