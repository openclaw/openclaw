import { runOutsidePreparedModelRuntimePluginGenerationScope } from "../agents/prepared-model-runtime-generation-scope.js";
import { getPreparedModelFactsRevision } from "../agents/prepared-model-runtime.publication-events.js";
import {
  resolveSessionUtilityPrimary,
  type SessionPrimary,
} from "../agents/session-utility-primary.js";
import { resolveUtilityModelRefForAgent } from "../agents/utility-model.js";
import { resolveSessionParentSessionKey } from "../channels/plugins/session-conversation.js";
import { runtimeConfigPublication } from "../config/runtime-config-publication.js";
import { resolveSessionAuthProfileOverrideSource } from "../config/sessions/auth-profile-override-provenance.js";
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

export function projectSessionUtilitySelection(entry: SessionEntry) {
  return {
    parentSessionKey: entry.parentSessionKey,
    providerOverride: entry.providerOverride,
    modelOverride: entry.modelOverride,
    modelSelectionLocked: entry.modelSelectionLocked,
    modelOverrideSource: entry.modelOverrideSource,
    modelOverrideRouteResolution: entry.modelOverrideRouteResolution,
    modelOverrideFallbackOriginProvider: entry.modelOverrideFallbackOriginProvider,
    modelOverrideFallbackOriginModel: entry.modelOverrideFallbackOriginModel,
    authProfileOverride: entry.authProfileOverride,
    authProfileOverrideSource: resolveSessionAuthProfileOverrideSource(entry),
  };
}

type SessionSelection = Partial<ReturnType<typeof projectSessionUtilitySelection>>;
const routeKey = (agentId: string, entry: SessionSelection | undefined) =>
  JSON.stringify([
    agentId,
    entry?.providerOverride,
    entry?.modelOverride,
    entry?.modelSelectionLocked,
    entry?.modelOverrideSource,
    entry?.modelOverrideRouteResolution,
    entry?.modelOverrideFallbackOriginProvider,
    entry?.modelOverrideFallbackOriginModel,
    entry?.authProfileOverride,
    resolveSessionAuthProfileOverrideSource(entry),
  ]);

type PreparedSessionUtilityRoute = {
  primary: SessionPrimary | undefined;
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
  source?: {
    sessionPrimary?: SessionPrimary;
    sessionKey?: string;
    readSourceEntry?: (key: string) => SessionEntry | undefined;
  },
): PreparedSessionUtilityRoute {
  let admitted = source && "sessionPrimary" in source ? source : undefined;
  const publication = sessionUtilityConfigRevision(cfg);
  const catalog = getPreparedModelFactsRevision();
  const metadata = getProcessGatewayPluginMetadataSnapshot();
  let generation = publication && routesByConfigRevision.get(publication);
  if (publication && (generation?.catalog !== catalog || generation.metadata !== metadata)) {
    generation = { catalog, metadata, routes: new LruCache(256) };
    routesByConfigRevision.set(publication, generation);
  }
  const inherits =
    entry?.modelOverrideSource !== "default" &&
    (entry?.parentSessionKey || resolveSessionParentSessionKey(source?.sessionKey));
  if (inherits && !admitted) {
    admitted = {
      sessionPrimary: inPublishedSessionUtilityScope(() =>
        resolveSessionUtilityPrimary(cfg, agentId, entry, source),
      ),
    };
  }
  const routes = generation?.routes;
  const key = routeKey(agentId, entry);
  const prepare = (cacheKey: string, captured?: { sessionPrimary?: SessionPrimary }) => {
    const read = () => {
      const primary = captured
        ? captured.sessionPrimary
        : resolveSessionUtilityPrimary(cfg, agentId, entry, source);
      return {
        primary,
        ref: resolveUtilityModelRefForAgent({ cfg, agentId, ...primary }),
      };
    };
    if (!routes) {
      return inPublishedSessionUtilityScope(read);
    }
    const route = inPublishedSessionUtilityScope(read);
    routes.set(cacheKey, route);
    return route;
  };
  if (!routes) {
    return prepare(key, admitted);
  }
  const route = inherits ? undefined : (routes.get(key) ?? prepare(key));
  const primary = admitted?.sessionPrimary;
  if (
    admitted &&
    (!route ||
      primary?.primaryModelRef !== route.primary?.primaryModelRef ||
      primary?.primaryModelId !== route.primary?.primaryModelId)
  ) {
    const admittedKey = JSON.stringify([key, primary?.primaryModelRef, primary?.primaryModelId]);
    return routes.get(admittedKey) ?? prepare(admittedKey, admitted);
  }
  return route ?? prepare(key);
}
