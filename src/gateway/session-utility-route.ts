import { resolveNativeModelPrimary } from "../agents/agent-scope.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { runOutsidePreparedModelRuntimePluginGenerationScope } from "../agents/prepared-model-runtime-generation-scope.js";
import { getPreparedModelFactsRevision } from "../agents/prepared-model-runtime.publication-events.js";
import { resolveSessionModelRef } from "../agents/session-model-ref.js";
import { resolveUtilityModelRefForAgent } from "../agents/utility-model.js";
import { runtimeConfigPublication } from "../config/runtime-config-publication.js";
import { resolveCollapsedSessionAuthPinSource } from "../config/sessions/auth-profile-override-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { LruCache } from "../infra/lru-cache.js";
import { getProcessGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import { runOutsidePluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";

export const sessionUtilityConfigRevision = (cfg: OpenClawConfig) => {
  const published = runtimeConfigPublication.current;
  return published?.config === cfg ? published.revision : undefined;
};

export const inPublishedSessionUtilityScope = <T>(run: () => T) =>
  runOutsidePreparedModelRuntimePluginGenerationScope(() =>
    runOutsidePluginRuntimeGenerationScope(run),
  );

function sessionProfilePin(entry?: Partial<SessionEntry>) {
  return resolveCollapsedSessionAuthPinSource(entry) === "auto"
    ? undefined
    : entry?.authProfileOverride;
}

export function projectSessionUtilitySelection(entry: SessionEntry) {
  return {
    providerOverride: entry.providerOverride,
    modelOverride: entry.modelOverride,
    modelOverrideSource: entry.modelOverrideSource,
    modelOverrideRouteResolution: entry.modelOverrideRouteResolution,
    modelOverrideFallbackOriginProvider: entry.modelOverrideFallbackOriginProvider,
    modelOverrideFallbackOriginModel: entry.modelOverrideFallbackOriginModel,
    authProfileOverride: sessionProfilePin(entry),
  };
}

type SessionSelection = Partial<ReturnType<typeof projectSessionUtilitySelection>>;
type SessionPrimary = ReturnType<typeof resolveSessionUtilityPrimary>;
const routeKey = (agentId: string, entry: SessionSelection | undefined) =>
  JSON.stringify([
    agentId,
    entry?.providerOverride,
    entry?.modelOverride,
    entry?.modelOverrideSource,
    entry?.modelOverrideRouteResolution,
    entry?.modelOverrideFallbackOriginProvider,
    entry?.modelOverrideFallbackOriginModel,
    sessionProfilePin(entry),
  ]);

type PreparedSessionUtilityRoute = {
  primary: SessionPrimary;
  ref: string | undefined;
};
const routesByConfigRevision = new WeakMap<
  object,
  {
    catalog: number;
    metadata: ReturnType<typeof getProcessGatewayPluginMetadataSnapshot>;
    routes: LruCache<PreparedSessionUtilityRoute>;
  }
>();

export function prepareSessionUtilityRoute(
  cfg: OpenClawConfig,
  agentId: string,
  entry?: SessionSelection,
  admitted?: { sessionPrimary?: SessionPrimary },
): PreparedSessionUtilityRoute {
  const publication = sessionUtilityConfigRevision(cfg);
  const catalog = getPreparedModelFactsRevision();
  const metadata = getProcessGatewayPluginMetadataSnapshot();
  let generation = publication && routesByConfigRevision.get(publication);
  if (publication && (generation?.catalog !== catalog || generation.metadata !== metadata)) {
    generation = { catalog, metadata, routes: new LruCache(256) };
    routesByConfigRevision.set(publication, generation);
  }
  const routes = generation?.routes;
  const key = routeKey(agentId, entry);
  const prepare = (cacheKey: string, captured?: { sessionPrimary?: SessionPrimary }) => {
    const read = () => {
      const primary = captured
        ? captured.sessionPrimary
        : resolveSessionUtilityPrimary(cfg, agentId, entry);
      return {
        primary,
        ref: resolveUtilityModelRefForAgent({ cfg, agentId, ...primary }),
      };
    };
    if (!routes) {
      return read();
    }
    const route = inPublishedSessionUtilityScope(read);
    routes.set(cacheKey, route);
    return route;
  };
  if (!routes) {
    return prepare(key, admitted);
  }
  const route = routes.get(key) ?? prepare(key);
  const primary = admitted?.sessionPrimary;
  if (
    admitted &&
    (primary?.primaryModelRef !== route.primary?.primaryModelRef ||
      primary?.primaryModelId !== route.primary?.primaryModelId)
  ) {
    const admittedKey = JSON.stringify([key, primary?.primaryModelRef, primary?.primaryModelId]);
    return routes.get(admittedKey) ?? prepare(admittedKey, admitted);
  }
  return route;
}

export function resolveSessionUtilityPrimary(
  cfg: OpenClawConfig,
  agentId: string,
  entry?: Partial<SessionEntry>,
  profileSource: "session" | "agent" = "session",
) {
  const model = resolveSessionModelRef(cfg, entry, agentId);
  if (!model) {
    return undefined;
  }
  let profile = profileSource === "session" ? sessionProfilePin(entry)?.trim() : undefined;
  if (!profile) {
    const configured = resolveNativeModelPrimary(cfg, agentId);
    const configuredProfile = configured && splitTrailingAuthProfile(configured).profile;
    if (
      configuredProfile &&
      resolveSessionModelRef(cfg, undefined, agentId)?.provider === model.provider
    ) {
      profile = configuredProfile;
    }
  }
  return {
    primaryProvider: model.provider,
    primaryModelId: model.model,
    primaryModelRef: model.provider + "/" + model.model + (profile ? "@" + profile : ""),
    preferredProfile: profile,
  };
}
