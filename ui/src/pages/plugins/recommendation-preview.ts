import type { RouteLocation } from "@openclaw/uirouter";
import { pluginCatalogIdFromPath } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import type { PluginDiscoveryDetailResult } from "../../lib/plugins/index.ts";
import type { PluginCatalogIdentity } from "./plugins-page-model.ts";

export type PluginRecommendationPreview = {
  identity: PluginCatalogIdentity & { packageName: string; version: string };
  isCurrent: (context: ApplicationContext) => boolean;
};

/** A click transfers display facts to one router location, not a cache keyed by URL. */
const previews = new WeakMap<RouteLocation, PluginRecommendationPreview>();

export function capturePluginRecommendationScope(
  context: ApplicationContext,
): PluginRecommendationPreview["isCurrent"] {
  const { gateway, agentSelection } = context;
  const { client, hello, sessionKey, pluginCapabilities } = gateway.snapshot;
  const generation = pluginCapabilities?.generation;
  const presentation = gatewayPresentationScope(gateway).key;
  const { intentRevision } = agentSelection;
  const { selectedId } = agentSelection.state;
  return (consumer) => {
    const current = gateway.snapshot;
    return (
      consumer === context &&
      context.gateway === gateway &&
      current.phase === "connected" &&
      current.client === client &&
      current.hello === hello &&
      current.pluginCapabilities?.generation === generation &&
      current.sessionKey === sessionKey &&
      gatewayPresentationScope(gateway).key === presentation &&
      context.agentSelection === agentSelection &&
      agentSelection.intentRevision === intentRevision &&
      agentSelection.state.selectedId === selectedId
    );
  };
}

export function pluginRecommendationPreview(
  id: string,
  result: PluginDiscoveryDetailResult,
  isCurrent: PluginRecommendationPreview["isCurrent"],
): PluginRecommendationPreview | undefined {
  const { plugin, detail } = result;
  const { packageName, selectedRelease } = detail ?? {};
  // This route asks for the current listing, not a pinned or locally substituted release.
  if (
    plugin.id !== id ||
    detail?.origin !== "clawhub" ||
    detail.requestedVersion ||
    !packageName ||
    plugin.catalog.packageName !== packageName ||
    !selectedRelease
  ) {
    return undefined;
  }
  const { name, summary, author, official, imageUrl } = plugin.catalog;
  return {
    identity: {
      id,
      packageName,
      version: selectedRelease.version,
      catalog: { name, summary, author, official, imageUrl: imageUrl ?? detail.author?.imageUrl },
    },
    isCurrent,
  };
}

export function navigateWithPluginRecommendationPreview(
  context: ApplicationContext,
  preview: PluginRecommendationPreview,
  navigate: () => void,
): void {
  const previous = context.router.getState().location;
  navigate();
  const location = context.router.getState().location;
  if (
    location !== previous &&
    !location.search &&
    !location.hash &&
    pluginCatalogIdFromPath(location.pathname, context.basePath) === preview.identity.id &&
    preview.isCurrent(context)
  ) {
    previews.set(location, preview);
  }
}

export function takePluginRecommendationPreview(context: ApplicationContext, id: string) {
  const location = context.router.getState().location;
  const preview = previews.get(location);
  if (preview?.identity.id !== id) {
    return undefined;
  }
  previews.delete(location);
  return preview.isCurrent(context) ? preview : undefined;
}
