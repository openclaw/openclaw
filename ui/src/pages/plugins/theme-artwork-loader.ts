import { matchControlUiResourceUrl } from "../../../../src/gateway/control-ui-resource-routes.js";
import { readAvatarGatewayContext } from "../../lib/identity-avatar-context.ts";
import { resolveUiTimeoutMs } from "../../lib/ui-timeouts.ts";
import {
  fetchProxiedIconBlobUrl,
  SVG_ARTWORK_MIME_TYPES,
  THEME_BACKGROUND_MIME_TYPES,
  type PluginThemeArtworkFetchParams,
} from "./icon-loader.ts";

const themeArtwork = new Map<string, Promise<string | null>>();

export function loadPluginThemeArtwork(
  params: PluginThemeArtworkFetchParams,
): Promise<string | null> {
  const cached = themeArtwork.get(params.url);
  if (cached) {
    return cached;
  }
  const context = readAvatarGatewayContext();
  const resourceBasePath = params.resourceBasePath ?? context.resourceBasePath;
  if (!matchControlUiResourceUrl("pluginThemeArt", params.url)) {
    return Promise.resolve(null);
  }
  const request = fetchProxiedIconBlobUrl(
    {
      auth: params.auth ?? {},
      authCandidates: params.auth ? undefined : context.authTokens,
      resourceBasePath,
      gatewayUrl: params.gatewayUrl ?? context.origin ?? window.location.origin,
      signal:
        params.signal ?? AbortSignal.timeout(resolveUiTimeoutMs("ui.theme.artwork-fetch", 15_000)),
    },
    `${resourceBasePath}${params.url}`,
    params.background ? THEME_BACKGROUND_MIME_TYPES : SVG_ARTWORK_MIME_TYPES,
  )
    .catch(() => null)
    .then((source) => {
      if (source === null && themeArtwork.get(params.url) === request) {
        themeArtwork.delete(params.url);
      }
      return source;
    });
  themeArtwork.set(params.url, request);
  return request;
}
