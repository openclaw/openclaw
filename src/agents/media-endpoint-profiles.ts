import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeMediaProviderId } from "../../packages/media-understanding-common/src/provider-id.js";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderEntry,
} from "../config/model-provider-config.js";
import type { ModelApi } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolveEffectiveHookTargetAgentId,
  resolveHookAgentPolicy,
  isHookAgentAllowed,
} from "../gateway/hooks-policy.js";
import {
  resolveConfiguredMediaEntryCapabilities,
  resolveEffectiveMediaEntryCapabilities,
} from "../media-understanding/entry-capabilities.js";
import { loadManifestMetadataSnapshot } from "../plugins/manifest-contract-eligibility.js";
import {
  createProviderModelRoutesResolver,
  resolveProviderModelPolicySurface,
} from "../plugins/provider-model-routes.js";
import { resolveAgentEntry, toAgentEntriesRecord } from "./agent-scope-config.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { DEFAULT_PROVIDER } from "./defaults.js";
import { resolveProviderEntryApiKeyProfileReference } from "./model-auth-provider-config.js";
import { modelTransportRoutesPhysicallyMatch } from "./model-compat-catalog.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { buildModelAliasIndex, resolveModelRefFromString } from "./model-selection-resolve.js";
import { resolveProviderIdForAuth } from "./provider-auth-aliases.js";

type ProfileEndpoint = { provider: string; model?: string; api?: ModelApi; baseUrl?: string };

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
  const hookScope = cfg.hooks?.enabled ? { agentPolicy: resolveHookAgentPolicy(cfg) } : undefined;
  const ownsHook = (agentId?: string) => {
    if (!hookScope || !params.agentId) {
      return false;
    }
    const target = resolveEffectiveHookTargetAgentId(hookScope, agentId, "mapping");
    return (
      target.ok &&
      target.effectiveAgentId === params.agentId &&
      isHookAgentAllowed(hookScope, target.effectiveAgentId)
    );
  };
  const pinConfig: OpenClawConfig = {
    ...cfg,
    agents: {
      ...cfg.agents,
      entries: toAgentEntriesRecord(agentEntry ? [agentEntry] : []),
    },
    channels: undefined,
    hooks:
      cfg.hooks?.enabled && params.agentId
        ? {
            ...cfg.hooks,
            mappings: cfg.hooks.mappings?.filter(
              (mapping) => mapping.action !== "wake" && ownsHook(mapping.agentId),
            ),
            gmail: ownsHook() ? cfg.hooks.gmail : undefined,
          }
        : undefined,
  };
  const selection = {
    cfg: pinConfig,
    agentId: params.agentId,
    defaultProvider: DEFAULT_PROVIDER,
    allowPluginNormalization: false,
  };
  const aliasIndex = buildModelAliasIndex(selection);
  const refs = collectConfiguredModelRefs(pinConfig, { includeChannelModelOverrides: false });
  const channelRefs = collectConfiguredModelRefs(
    { channels: cfg.channels },
    {
      includeChannelModelOverrides: false,
    },
  ).filter((ref) => splitTrailingAuthProfile(ref.value).profile);
  if (params.agentId && channelRefs.length) {
    const [
      { getBundledChannelSetupPlugin },
      { listActiveChannelSetupPlugins },
      { resolveMergedAccountConfig },
      { collectChannelAccountRouteAgentIds },
    ] = await Promise.all([
      import("../channels/plugins/bundled.js"),
      import("../channels/plugins/setup-registry.js"),
      import("../config/channel-account-config.js"),
      import("../routing/channel-route-targets.js"),
    ]);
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
      const accounts = Object.fromEntries(
        Object.entries(asOptionalRecord(channelConfig.accounts) ?? {}).flatMap(([id, account]) =>
          isRecord(account) ? [[id, account] as const] : [],
        ),
      );
      for (const accountId of plugin?.config.listAccountIds(cfg) ?? []) {
        const account = resolveMergedAccountConfig({
          channelConfig,
          accounts,
          accountId,
          channelId: channel,
        });
        if (
          account.enabled === false ||
          !collectChannelAccountRouteAgentIds(cfg, channel, accountId).includes(params.agentId)
        ) {
          continue;
        }
        refs.push(
          ...collectConfiguredModelRefs(
            { channels: { [channel]: account } },
            {
              includeChannelModelOverrides: false,
            },
          ).filter((ref) => asOptionalRecord(account[ref.path.split(".")[2]!])?.enabled !== false),
        );
      }
    }
  }
  const pins = refs
    .filter((ref) => ref.kind === "selector" && !ref.capability)
    .flatMap((ref) => {
      const profileId = splitTrailingAuthProfile(ref.value).profile;
      const resolved =
        profileId && resolveModelRefFromString({ ...selection, aliasIndex, raw: ref.value });
      return profileId && resolved ? [{ profileId, ...resolved.ref }] : [];
    });
  const providerRegistry = entries.some((entry) => !resolveConfiguredMediaEntryCapabilities(entry))
    ? (
        await import("../media-understanding/provider-capability-registry.js")
      ).buildMediaUnderstandingCapabilityRegistry(cfg)
    : new Map();
  const authScope = { config: cfg, workspaceDir, env };
  const resolveEndpoints = (target: ProfileEndpoint): string[] => {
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
      return routes.routes.flatMap((route) => normalizeOptionalString(route.baseUrl) ?? []);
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
    return baseUrl ? [baseUrl] : [];
  };
  const sameEndpoint = (left: string, right: string) =>
    modelTransportRoutesPhysicallyMatch({ baseUrl: left }, { baseUrl: right });
  return (target) => {
    const endpoints = resolveEndpoints(target);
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
        resolveEndpoints(pin).some((endpoint) =>
          endpoints.some((targetEndpoint) => sameEndpoint(endpoint, targetEndpoint)),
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
        const mediaUrl =
          normalizeOptionalString(entry.baseUrl) ??
          normalizeOptionalString(cfg.tools?.media?.[capability]?.baseUrl) ??
          normalizeOptionalString(
            resolveMergedModelProviderEntry(cfg, entryProvider)?.providerConfig?.baseUrl,
          );
        const shared = !mediaUrl || endpoints.some((endpoint) => sameEndpoint(endpoint, mediaUrl));
        if (shared && cfg.tools?.media?.[capability]?.enabled === false) {
          continue;
        }
        (shared ? here : elsewhere).add(profileId);
      }
    }
    return [...elsewhere].filter((profileId) => !here.has(profileId));
  };
}
