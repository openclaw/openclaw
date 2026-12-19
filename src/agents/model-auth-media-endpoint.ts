import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { normalizeMediaProviderId } from "../../packages/media-understanding-common/src/provider-id.js";
import { MODEL_APIS } from "../config/model-config-vocabulary.js";
import { resolveAgentModelPrimaryValue } from "../config/model-input.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolveConfiguredMediaEntryCapabilities,
  resolveEffectiveMediaEntryCapabilities,
} from "../media-understanding/entry-capabilities.js";
import { buildMediaUnderstandingCapabilityRegistry } from "../media-understanding/provider-capability-registry.js";
import { resolveProviderRequestEndpoint } from "../media-understanding/provider-request-endpoint.js";
import { resolvePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import {
  createProviderModelRoutesResolver,
  resolveProviderModelPolicySurface,
} from "../plugins/provider-model-routes.js";
import { getProviderOwnerIndex } from "../plugins/provider-owner-index.js";
import { resolveNativeModelPrimary } from "./agent-scope-config.js";
import type { AuthProfileCredential } from "./auth-profiles/types.js";
import { DEFAULT_PROVIDER } from "./defaults.js";
import { resolveProviderModelAuthPolicy } from "./model-auth-policy.js";
import { modelTransportRoutesPhysicallyMatch } from "./model-compat-catalog.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import {
  buildModelAliasIndex,
  resolveConfiguredModelFallbacks,
  resolveModelRefFromString,
} from "./model-selection-resolve.js";
import { resolveProviderIdForAuth } from "./provider-auth-aliases.js";
import { readUtilityModelSetting } from "./utility-model-setting.js";

export function createMediaEndpointProfileFilter(params: {
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  workspaceDir?: string;
  agentId?: string;
}) {
  const cfg = params.config ?? {};
  const bindings = (cfg.tools?.media?.models ?? []).filter(
    (entry) =>
      (entry.type ?? (entry.command ? "cli" : "provider")) === "provider" && entry.profile?.trim(),
  );
  const registry = bindings.some((entry) => !resolveConfiguredMediaEntryCapabilities(entry))
    ? buildMediaUnderstandingCapabilityRegistry(cfg)
    : new Map();
  const selection = {
    cfg,
    agentId: params.agentId,
    defaultProvider: DEFAULT_PROVIDER,
    allowPluginNormalization: false,
  };
  const pins = () => {
    const utility = readUtilityModelSetting(cfg, params.agentId);
    const aliasIndex = buildModelAliasIndex(selection);
    return [
      params.agentId
        ? resolveNativeModelPrimary(cfg, params.agentId)
        : resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model),
      ...resolveConfiguredModelFallbacks(selection),
      ...(utility.kind === "explicit" ? [utility.modelRef] : []),
      ...(utility.kind !== "disabled" ? utility.fallbacks : []),
    ].flatMap((raw) => {
      const { profile } = splitTrailingAuthProfile(raw ?? "");
      const resolved =
        profile && raw ? resolveModelRefFromString({ ...selection, raw, aliasIndex }) : null;
      return resolved ? [{ ...resolved.ref, profile }] : [];
    });
  };
  let configuredPins: ReturnType<typeof pins> | undefined;
  let metadata: ReturnType<typeof resolvePluginMetadataSnapshot> | undefined;
  const routesFor = (
    provider: string,
    model?: string,
    observation?: { api?: string | null; baseUrl?: unknown },
  ) => {
    const observed = observation
      ? { api: MODEL_APIS.find((api) => api === observation.api), baseUrl: observation.baseUrl }
      : undefined;
    const configured = findNormalizedProviderValue(cfg.models?.providers, provider);
    const surface = resolveProviderModelPolicySurface(provider);
    const resolveRoutes =
      model || observed
        ? createProviderModelRoutesResolver({ provider, config: cfg, env: params.env, surface })
        : undefined;
    const initial = resolveRoutes?.({
      modelId: model,
      observedRoutes: observed ? [observed] : undefined,
    });
    if (initial && initial.kind !== "indeterminate") {
      return initial.kind === "routes" ? initial.routes : [];
    }
    metadata ??= resolvePluginMetadataSnapshot(params);
    const [owner, ...otherOwners] =
      getProviderOwnerIndex(metadata.manifestRegistry).refs.get(provider) ?? [];
    const catalog =
      owner && otherOwners.length === 0 ? metadata.byPluginId.get(owner)?.modelCatalog : undefined;
    const alias = findNormalizedProviderValue(catalog?.aliases, provider);
    const defaults = findNormalizedProviderValue(catalog?.providers, alias?.provider ?? provider);
    const row = model ? configured?.models?.find((entry) => entry.id === model) : undefined;
    const fallback = model ? defaults?.models.find((entry) => entry.id === model) : undefined;
    const route = {
      api:
        row?.api ??
        configured?.api ??
        observed?.api ??
        fallback?.api ??
        alias?.api ??
        defaults?.api,
      baseUrl:
        row?.baseUrl ??
        configured?.baseUrl ??
        observed?.baseUrl ??
        fallback?.baseUrl ??
        alias?.baseUrl ??
        defaults?.baseUrl,
    };
    const resolution = resolveRoutes
      ? resolveRoutes({ modelId: model, observedRoutes: [route] })
      : surface?.resolveModelRoutes?.({
          provider,
          capability: "catalog",
          configuredProvider: configured
            ? { api: configured.api, baseUrl: configured.baseUrl }
            : undefined,
          observedRoutes: [route],
          env: params.env ?? process.env,
        });
    return resolution?.kind === "routes"
      ? resolution.routes
      : !surface?.resolveModelRoutes
        ? [route]
        : [];
  };
  return (target: {
    provider: string;
    profileId: string;
    profile: Pick<AuthProfileCredential, "type"> | undefined;
    boundProfileId?: string;
    model?: string;
    route?: { api?: string | null; baseUrl?: unknown };
  }): boolean => {
    if (
      !bindings.length ||
      (target.profile?.type !== "api_key" && target.profile?.type !== "token") ||
      target.boundProfileId === target.profileId
    ) {
      return true;
    }
    const provider = normalizeProviderId(target.provider);
    const authProvider = resolveProviderIdForAuth(provider, params);
    const uses = bindings.filter(
      (entry) =>
        entry.profile?.trim() === target.profileId &&
        resolveProviderIdForAuth(entry.provider ?? "", params) === authProvider,
    );
    if (
      !uses.length ||
      uses.some((entry) => {
        const capabilities = resolveEffectiveMediaEntryCapabilities({
          entry,
          providerRegistry: registry,
        });
        return capabilities?.length !== 1 || capabilities[0] !== "audio";
      })
    ) {
      return true;
    }
    const declaredPolicy = resolveProviderModelPolicySurface(provider)?.resolveModelAuthPolicy?.({
      provider,
      mode: target.profile.type,
    });
    if (declaredPolicy?.compatible && declaredPolicy.authRequirement === "subscription") {
      return true;
    }
    const routes = routesFor(provider, target.model, target.route).filter((route) => {
      const policy = resolveProviderModelAuthPolicy({
        provider,
        mode: target.profile?.type,
        api: route.api ?? undefined,
        baseUrl: typeof route.baseUrl === "string" ? route.baseUrl : undefined,
      });
      return (
        policy.compatible &&
        policy.authRequirement !== null &&
        (!("authRequirement" in route) || route.authRequirement === policy.authRequirement)
      );
    });
    if (
      !routes.length ||
      routes.some((route) => typeof route.baseUrl !== "string" || !URL.parse(route.baseUrl))
    ) {
      return true;
    }
    const elsewhere = uses.every((entry) => {
      const providerId = normalizeMediaProviderId(entry.provider ?? "");
      const { baseUrl } = resolveProviderRequestEndpoint({
        cfg,
        entry,
        config: cfg.tools?.media?.audio,
        providerId,
      });
      const endpoint =
        resolveProviderModelPolicySurface(providerId)?.normalizeMediaRequestBaseUrl?.({
          provider: providerId,
          capability: "audio",
          baseUrl,
        }) ?? baseUrl;
      return Boolean(
        endpoint?.trim() &&
        URL.parse(endpoint) &&
        routes.every((route) => !modelTransportRoutesPhysicallyMatch(route, { baseUrl: endpoint })),
      );
    });
    if (!elsewhere) {
      return true;
    }
    configuredPins ??= pins();
    return configuredPins.some(
      (pin) =>
        pin.profile === target.profileId &&
        normalizeProviderId(pin.provider) === provider &&
        (target.model
          ? pin.model === target.model
          : routesFor(provider, pin.model).some((pinRoute) =>
              routes.some((route) => modelTransportRoutesPhysicallyMatch(route, pinRoute)),
            )),
    );
  };
}
