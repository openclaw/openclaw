import { buildControlUiResourcePath } from "../../../../src/gateway/control-ui-resource-routes.js";
import { fetchControlUiResource } from "../../app/browser-http.ts";
import { resolveControlUiAuthCandidates } from "../../app/control-ui-auth.ts";
import { hasSameOriginGatewayTransport } from "../../dev-gateway.ts";

const ALLOWED_PLUGIN_ICON_MIME_TYPES = new Set(["image/png", "image/svg+xml", "image/x-icon"]);
export const SVG_ARTWORK_MIME_TYPES = new Set(["image/svg+xml"]);
export const THEME_BACKGROUND_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

type FetchProxiedIconParams = {
  auth: Parameters<typeof resolveControlUiAuthCandidates>[0];
  authCandidates?: readonly string[];
  resourceBasePath: string;
  gatewayUrl: string;
  signal: AbortSignal;
};

export type PluginIconFetchContext = Omit<FetchProxiedIconParams, "signal">;

function cancelUnreadResponseBody(response: Response): void {
  if (!response.bodyUsed) {
    // Cancellation is best-effort cleanup; a stalled stream must not block
    // auth fallback or completion of the rejected icon request.
    void response.body?.cancel().catch(() => undefined);
  }
}

export async function fetchProxiedIconBlobUrl(
  params: FetchProxiedIconParams,
  routeUrl: string,
  allowedTypes: ReadonlySet<string> = ALLOWED_PLUGIN_ICON_MIME_TYPES,
): Promise<string | null> {
  if (!hasSameOriginGatewayTransport(params.gatewayUrl)) {
    return null;
  }
  const authCandidates = params.authCandidates ?? resolveControlUiAuthCandidates(params.auth);
  const attempts = authCandidates.length > 0 ? authCandidates : [""];
  for (const candidate of attempts) {
    const headers: Record<string, string> = {
      Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,image/svg+xml",
    };
    if (candidate) {
      headers.Authorization = `Bearer ${candidate}`;
    }
    const response = await fetchControlUiResource(routeUrl, {
      method: "GET",
      headers,
      credentials: "same-origin",
      signal: params.signal,
    });
    if (!response.ok) {
      // Retry and rejection paths never consume the stream. Release it without
      // delaying the auth fallback or the rejected icon result.
      cancelUnreadResponseBody(response);
      if (response.status === 401 || response.status === 403) {
        continue;
      }
      return null;
    }
    const contentType =
      response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    if (!allowedTypes.has(contentType)) {
      cancelUnreadResponseBody(response);
      return null;
    }
    const source = await response.blob();
    const rendered =
      contentType === "image/svg+xml"
        ? await import("./svg-icon-rasterizer.ts").then(({ rasterizeSvg }) => rasterizeSvg(source))
        : source;
    return rendered ? URL.createObjectURL(rendered) : null;
  }
  return null;
}

export function fetchPluginIconBlobUrl(
  params: FetchProxiedIconParams & { pluginId: string },
): Promise<string | null> {
  return fetchProxiedIconBlobUrl(
    params,
    buildControlUiResourcePath("pluginIcon", params.resourceBasePath, params.pluginId),
  );
}

export function fetchPluginActivityIconBlobUrl(
  params: FetchProxiedIconParams & { pluginId: string; tool?: string },
): Promise<string | null> {
  const path = buildControlUiResourcePath(
    "pluginActivityIcon",
    params.resourceBasePath,
    params.pluginId,
  );
  const routeUrl = params.tool ? `${path}?tool=${encodeURIComponent(params.tool)}` : path;
  return fetchProxiedIconBlobUrl(params, routeUrl, SVG_ARTWORK_MIME_TYPES);
}

export function fetchCatalogIconBlobUrl(
  params: FetchProxiedIconParams & { iconUrl: string },
): Promise<string | null> {
  return fetchProxiedIconBlobUrl(
    params,
    buildControlUiResourcePath("catalogIcon", params.resourceBasePath, params.iconUrl),
  );
}

export function fetchLinkFaviconBlobUrl(
  params: FetchProxiedIconParams & { hostname: string },
): Promise<string | null> {
  return fetchProxiedIconBlobUrl(
    params,
    buildControlUiResourcePath("linkFavicon", params.resourceBasePath, params.hostname),
  );
}

export type PluginThemeArtworkFetchParams = {
  url: string;
  /** Canvas backgrounds are raster images; every other theme artwork kind is SVG. */
  background?: boolean;
} & Partial<FetchProxiedIconParams>;

export function fetchPluginThemeArtworkBlobUrl(
  params: PluginThemeArtworkFetchParams,
): Promise<string | null> {
  return import("./theme-artwork-loader.ts").then(({ loadPluginThemeArtwork }) =>
    loadPluginThemeArtwork(params),
  );
}
