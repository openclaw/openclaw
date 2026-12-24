import { closeSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import pLimit from "p-limit";
import { startsWithSvgRootElement } from "../../packages/gateway-protocol/src/svg-image.js";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { openRootFile, readFileDescriptorBounded } from "../infra/boundary-file-read.js";
import {
  fetchClawHubJson,
  readClawHubStringField,
  resolveClawHubImageUrl,
} from "../infra/clawhub-client.js";
import { LruCache } from "../infra/lru-cache.js";
import { normalizeHostname } from "../infra/net/hostname.js";
import { isBlockedHostnameOrIp } from "../infra/net/ssrf.js";
import { readRemoteMediaBuffer } from "../media/fetch.js";
import { readImageMetadataFromHeader } from "../media/image-header-metadata.js";
import { createImageProcessor, MAX_IMAGE_INPUT_PIXELS } from "../media/image-ops.js";
import { resolveClawHubCatalogIconUrl } from "../plugins/catalog-icon-registry.js";
import {
  prepareInstalledClawHubRelease,
  type ManagedPluginClawHubIconSource,
} from "../plugins/management-catalog.js";
import {
  resolveManagedPluginIconSources,
  resolveManagedPluginActivityIconSource,
  resolveManagedSetupCatalogIconUrl,
} from "../plugins/management-service.js";
import {
  isPluginActivityToolName,
  PLUGIN_ACTIVITY_ICON_MAX_BYTES,
} from "../plugins/portable-icon-paths.js";
import { parseControlUiResourcePath } from "./control-ui-contract.js";
import { respondNotFound as sendNotFound } from "./control-ui-http-utils.js";
import { loadControlUiLinkMetadata } from "./control-ui-link-preview.js";
import { sendMethodNotAllowed } from "./http-common.js";
import {
  createHttpImageRepresentation,
  resolveHttpImageMimeType,
  sendHttpImageResponse,
  type HttpImageRepresentation,
} from "./http-image-response.js";
import type { GatewayHttpRequestAuthOptions } from "./http-request-authority.js";
import { authorizeControlUiReadRequestOrReply } from "./http-utils.js";

const PLUGIN_ID_RE =
  /^(?:[a-z0-9][a-z0-9._-]{0,127}|@[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,127})$/iu;
const SVG_MIME_TYPE = "image/svg+xml";
const PLUGIN_ICON_CACHE_MAX_ENTRIES = 128;
export const LINK_FAVICON_MAX_BYTES = 64 * 1024;
const LINK_FAVICON_NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const LINK_FAVICON_MAX_OUTSTANDING_FETCHES = 32;
const linkFaviconFetchLimit = pLimit(4);

export const PLUGIN_ICON_MAX_BYTES = 256 * 1024;
export const PLUGIN_ICON_MAX_REDIRECTS = 3;
export const PLUGIN_ICON_REQUEST_TIMEOUT_MS = 5_000;
export const PLUGIN_ICON_CACHE_TTL_MS = 60 * 60 * 1000;

type PluginIconCacheEntry = {
  expiresAt: number;
  promise: Promise<HttpImageRepresentation | null>;
};

let pluginIconCache = new LruCache<PluginIconCacheEntry>(PLUGIN_ICON_CACHE_MAX_ENTRIES);
const pluginIconImageProcessor = createImageProcessor();

function normalizeLinkFaviconHostname(value: string): string | null {
  if (value.length > 253) {
    return null;
  }
  const normalized = normalizeHostname(value);
  if (!normalized || isIP(normalized) !== 0 || isBlockedHostnameOrIp(normalized)) {
    return null;
  }
  return URL.parse(`https://${normalized}/`)?.hostname === normalized ? normalized : null;
}

async function validateImageMime(body: Buffer, contentType: string): Promise<boolean> {
  if (contentType === SVG_MIME_TYPE) {
    const text = body.toString("utf8");
    return (
      !text.includes("\0") && !/<!doctype|<!entity/iu.test(text) && startsWithSvgRootElement(text)
    );
  }
  const { fileTypeFromBuffer } = await import("file-type");
  const detected = await fileTypeFromBuffer(body);
  return resolveHttpImageMimeType(detected?.mime) === contentType;
}

function rememberIcon(
  cacheKey: string,
  promise: PluginIconCacheEntry["promise"],
  expiresAt: number,
  retainFailureForMs?: number,
): PluginIconCacheEntry["promise"] {
  const entry = { expiresAt, promise };
  pluginIconCache.set(cacheKey, entry);
  return promise.then((result) => {
    if (!result && pluginIconCache.peek(cacheKey) === entry) {
      if (retainFailureForMs) {
        entry.expiresAt = Date.now() + retainFailureForMs;
      } else {
        pluginIconCache.delete(cacheKey);
      }
    }
    return result;
  });
}

function readCachedIcon(cacheKey: string, now: number): PluginIconCacheEntry | undefined {
  const cached = pluginIconCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached;
  }
  pluginIconCache.delete(cacheKey);
  return undefined;
}

async function normalizeIconPayload(params: {
  body: Buffer;
  contentType: string | undefined;
  maxBytes: number;
}): Promise<HttpImageRepresentation | null> {
  const contentType = resolveHttpImageMimeType(params.contentType);
  if (!contentType || !(await validateImageMime(params.body, contentType))) {
    return null;
  }
  if (contentType === SVG_MIME_TYPE || contentType === "image/x-icon") {
    return createHttpImageRepresentation(params.body, contentType);
  }
  const metadata = readImageMetadataFromHeader(params.body);
  if (
    !metadata ||
    !Number.isInteger(metadata.width) ||
    !Number.isInteger(metadata.height) ||
    metadata.width <= 0 ||
    metadata.height <= 0 ||
    metadata.width > MAX_IMAGE_INPUT_PIXELS / metadata.height
  ) {
    return null;
  }
  const normalized = await pluginIconImageProcessor.encode(params.body, {
    format: "png",
    compressionLevel: 9,
    resize: {
      fit: "inside",
      maxSide: 256,
      enlarge: false,
    },
  });
  if (normalized.data.byteLength > params.maxBytes) {
    return null;
  }
  return createHttpImageRepresentation(normalized.data, "image/png");
}

async function loadPackageIcon(params: {
  path: string;
  rootPath: string;
  rejectHardlinks: boolean;
  activity?: boolean;
}): Promise<HttpImageRepresentation | null> {
  const maxBytes = params.activity ? PLUGIN_ACTIVITY_ICON_MAX_BYTES : PLUGIN_ICON_MAX_BYTES;
  const opened = await openRootFile({
    absolutePath: params.path,
    rootPath: params.rootPath,
    boundaryLabel: "plugin package directory",
    maxBytes,
    rejectHardlinks: params.rejectHardlinks,
  });
  if (!opened.ok) {
    return null;
  }
  try {
    const body = await readFileDescriptorBounded(opened.fd, maxBytes);
    if (body.byteLength < 1) {
      return null;
    }
    return await normalizeIconPayload({
      body,
      contentType: params.activity ? SVG_MIME_TYPE : "image/png",
      maxBytes,
    });
  } catch {
    return null;
  } finally {
    closeSync(opened.fd);
  }
}

function catalogImageUrl(iconUrl: string) {
  const parsed = URL.parse(iconUrl);
  if (
    !parsed ||
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    !parsed.hostname ||
    parsed.hash
  ) {
    return undefined;
  }

  return parsed.href;
}

async function loadCatalogIcon(params: {
  iconUrl: string;
  maxBytes?: number;
  requireHttps?: boolean;
  signal?: AbortSignal;
  beforeRequest?: () => void;
}): Promise<HttpImageRepresentation | null> {
  const url = catalogImageUrl(params.iconUrl);
  if (!url) {
    return null;
  }

  try {
    const loaded = await readRemoteMediaBuffer({
      url,
      maxBytes: params.maxBytes ?? PLUGIN_ICON_MAX_BYTES,
      maxRedirects: PLUGIN_ICON_MAX_REDIRECTS,
      requireHttps: params.requireHttps,
      timeoutMs: PLUGIN_ICON_REQUEST_TIMEOUT_MS,
      responseHeaderTimeoutMs: PLUGIN_ICON_REQUEST_TIMEOUT_MS,
      readIdleTimeoutMs: PLUGIN_ICON_REQUEST_TIMEOUT_MS,
      ...(params.beforeRequest ? { beforeRequest: params.beforeRequest } : {}),
      requestInit: {
        ...(params.signal ? { signal: params.signal } : {}),
        headers: {
          Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,image/svg+xml",
        },
      },
    });
    return await normalizeIconPayload({
      body: loaded.buffer,
      contentType: loaded.contentType,
      maxBytes: params.maxBytes ?? PLUGIN_ICON_MAX_BYTES,
    });
  } catch {
    return null;
  }
}

async function loadLinkFavicon(hostname: string): Promise<HttpImageRepresentation | null> {
  const signal = AbortSignal.timeout(PLUGIN_ICON_REQUEST_TIMEOUT_MS);
  const beforeRequest = () => signal.throwIfAborted();
  const loadIcon = (iconUrl: string) =>
    loadCatalogIcon({
      iconUrl,
      maxBytes: LINK_FAVICON_MAX_BYTES,
      requireHttps: true,
      signal,
      beforeRequest,
    });
  const origin = new URL(`https://${hostname}/`);
  const conventionalUrl = new URL("/favicon.ico", origin).href;
  const conventional = await loadIcon(conventionalUrl);
  if (conventional) {
    return conventional;
  }
  const page = await loadControlUiLinkMetadata(
    origin,
    () => {
      beforeRequest();
      return true;
    },
    signal,
    { requireHttps: true, allowSvgIcons: true },
  );
  for (const iconUrl of page?.icons ?? []) {
    if (iconUrl === conventionalUrl) {
      continue;
    }
    const icon = await loadIcon(iconUrl);
    if (icon) {
      return icon;
    }
  }
  return null;
}

export function clearPluginIconCacheForTest(): void {
  pluginIconCache = new LruCache(PLUGIN_ICON_CACHE_MAX_ENTRIES);
}

function packageArtwork(
  source: ManagedPluginClawHubIconSource,
  value: unknown,
  verifiedVersion: string | undefined,
  publisherOnly: boolean | undefined,
) {
  if (!isRecord(value) || !isRecord(value.package)) {
    throw new Error("Malformed ClawHub plugin icon response: expected a package object.");
  }
  if (value.package.name !== source.packageName) {
    throw new Error("ClawHub plugin icon response changed the requested package identity.");
  }
  const owner = value.owner;
  if (owner != null && !isRecord(owner)) {
    throw new Error("Malformed ClawHub plugin icon response: expected an owner object.");
  }
  // Prepared legacy releases need the same current-version check as cold reads.
  const packageIcon =
    publisherOnly ||
    (verifiedVersion !== undefined && value.package.latestVersion !== verifiedVersion)
      ? undefined
      : readClawHubStringField(value.package, "icon", "plugin icon");
  const image = owner ? readClawHubStringField(owner, "image", "plugin owner") : undefined;
  return [packageIcon, image].flatMap((url) => {
    const valid = url && catalogImageUrl(resolveClawHubImageUrl(url, source.baseUrl) ?? url);
    return valid ? [valid] : [];
  });
}

async function loadPluginIcon(
  sources: Awaited<ReturnType<typeof resolveManagedPluginIconSources>>,
): Promise<HttpImageRepresentation | null> {
  // The Control UI gives this whole request 10s, including release discovery.
  // Leave transport headroom and reserve time for distinct fallback images.
  const deadline = performance.now() + 9_500;
  const attempted = new Set<string>();
  const readPackage = (source: ManagedPluginClawHubIconSource) =>
    fetchClawHubJson<unknown>({
      baseUrl: source.baseUrl,
      skipAuth: true,
      timeoutMs: PLUGIN_ICON_REQUEST_TIMEOUT_MS,
      path: `/api/v1/packages/${encodeURIComponent(source.packageName)}`,
      retryTransientReads: false,
    });
  const pending = new Map<ManagedPluginClawHubIconSource, Promise<unknown>>();
  // Overlap metadata only. Keep release and local artwork first within the UI's 10s budget.
  const startFallback = async (
    primary: Promise<unknown>,
    fallback?: ManagedPluginClawHubIconSource,
  ) => {
    if (
      fallback &&
      !pending.has(fallback) &&
      (await raceWithTimeout(
        primary.then(() => false),
        1_000,
        () => true,
      ))
    ) {
      pending.set(
        fallback,
        readPackage(fallback).catch(() => null),
      );
    }
  };
  const loadArtwork = async (
    candidates: (string | undefined)[],
    requireHttps: boolean | undefined,
    fallback?: {
      source: ManagedPluginClawHubIconSource;
      verifiedVersion?: string;
      publisherOnly?: boolean;
    },
  ) => {
    const urls = [...new Set(candidates.map((url) => url && catalogImageUrl(url)))].filter(
      (url): url is string => Boolean(url && !attempted.has(url)),
    );
    for (const [index, iconUrl] of urls.entries()) {
      const started = performance.now();
      if (started >= deadline) {
        return null;
      }
      const controller = new AbortController();
      attempted.add(iconUrl);
      const loading = loadCatalogIcon({ iconUrl, requireHttps, signal: controller.signal });
      // The package read can start during either discovery or this download.
      // Budget from the same read, but never hold a completed image for metadata.
      let extra: string[] = [];
      if (fallback) {
        await startFallback(loading, fallback.source);
        const metadata = pending.get(fallback.source);
        if (metadata) {
          const eligible = metadata
            .then((value) =>
              packageArtwork(
                fallback.source,
                value,
                fallback.verifiedVersion,
                fallback.publisherOnly,
              ),
            )
            .catch(() => []);
          extra = await raceWithTimeout(
            Promise.race([eligible, loading.then(() => [])]),
            Math.max(
              0,
              Math.min(deadline, started + PLUGIN_ICON_REQUEST_TIMEOUT_MS) - performance.now(),
            ),
            () => [],
          );
        }
      }
      const fallbacks = new Set([
        ...urls.slice(index + 1),
        ...extra.filter((url) => !attempted.has(url)),
      ]);
      const stopAt = Math.min(
        started + PLUGIN_ICON_REQUEST_TIMEOUT_MS,
        deadline,
        Math.max(started + 1_000, deadline - fallbacks.size * 2_250),
      );
      const icon = await raceWithTimeout(loading, Math.max(0, stopAt - performance.now()), () => {
        controller.abort();
        return null;
      });
      if (icon) {
        return icon;
      }
    }
    return null;
  };
  for (const [index, source] of sources.entries()) {
    if (source.kind !== "clawhub") {
      if (source.kind === "clawhub-release" && source.iconUrl) {
        const next = sources[index + 1];
        const icon = await loadArtwork(
          [source.iconUrl],
          true,
          next?.kind === "clawhub"
            ? {
                source: next,
                verifiedVersion: next.verifiedVersion,
                publisherOnly: next.publisherOnly,
              }
            : undefined,
        );
        if (icon) {
          return icon;
        }
      }
      const file = source.kind === "file" ? source : source.file;
      const icon = file && (await loadPackageIcon(file));
      if (icon) {
        return icon;
      }
    } else {
      try {
        let { verifiedVersion, publisherOnly } = source;
        if (source.legacyRelease) {
          const file = source.file && (await loadPackageIcon(source.file));
          if (file) {
            return file;
          }
          const preparation = prepareInstalledClawHubRelease(source.legacyRelease);
          if (source.legacyRelease.pinned) {
            await startFallback(preparation, source);
          }
          const { release, artwork } = await preparation;
          const lookup = artwork.packageLookup;
          const icon = await loadArtwork(
            [release?.iconUrl, artwork.packageIcon, artwork.publisherIcon],
            true,
            lookup
              ? {
                  source,
                  verifiedVersion: lookup.verifiedVersion,
                  publisherOnly: !lookup.verifiedVersion,
                }
              : undefined,
          );
          if (icon) {
            return icon;
          }
          if (!lookup) {
            continue;
          }
          verifiedVersion = lookup.verifiedVersion;
          publisherOnly = !verifiedVersion;
        }
        const value = await (pending.get(source) ?? readPackage(source));
        const urls = packageArtwork(source, value, verifiedVersion, publisherOnly);
        if (!source.legacyRelease && !verifiedVersion && !publisherOnly) {
          // Native plugins have no release discovery step. Keep their full
          // per-image timeout and package-before-publisher fallback order.
          for (const iconUrl of urls) {
            const icon = await loadCatalogIcon({ iconUrl });
            if (icon) {
              return icon;
            }
          }
          continue;
        }
        const icon = await loadArtwork(
          urls,
          Boolean(source.legacyRelease || verifiedVersion) || undefined,
        );
        if (icon) {
          return icon;
        }
      } catch {}
    }
  }
  return null;
}

export async function handlePluginIconHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: GatewayHttpRequestAuthOptions & {
    config: OpenClawConfig;
    basePath?: string;
  },
): Promise<boolean> {
  const requestUrl = req.url ? new URL(req.url, "http://localhost") : undefined;
  const pathname = requestUrl?.pathname;
  const pluginRequest = parseControlUiResourcePath("pluginIcon", pathname, opts.basePath);
  const activityRequest = parseControlUiResourcePath("pluginActivityIcon", pathname, opts.basePath);
  const catalogRequest = parseControlUiResourcePath("catalogIcon", pathname, opts.basePath);
  const faviconRequest = parseControlUiResourcePath("linkFavicon", pathname, opts.basePath);
  if (
    !pluginRequest.matched &&
    !activityRequest.matched &&
    !catalogRequest.matched &&
    !faviconRequest.matched
  ) {
    return false;
  }
  const packageRequest = activityRequest.matched ? activityRequest : pluginRequest;
  const pluginId =
    packageRequest.matched && packageRequest.value && PLUGIN_ID_RE.test(packageRequest.value)
      ? packageRequest.value
      : null;
  const toolNames = activityRequest.matched ? (requestUrl?.searchParams.getAll("tool") ?? []) : [];
  const toolName = toolNames[0];
  const catalogIconUrl = catalogRequest.matched ? catalogRequest.value : null;
  const faviconHostname = faviconRequest.matched
    ? faviconRequest.value
      ? normalizeLinkFaviconHostname(faviconRequest.value)
      : null
    : null;
  const method = req.method;
  if (method !== "GET" && method !== "HEAD") {
    sendMethodNotAllowed(res, "GET, HEAD");
    return true;
  }
  const requestAuth = await authorizeControlUiReadRequestOrReply({
    ...opts,
    req,
    res,
    cfg: opts.cfg ?? opts.config,
    allowTailscalePresentationRead: pluginRequest.matched || activityRequest.matched,
  });
  if (!requestAuth) {
    return true;
  }

  if (
    activityRequest.matched &&
    (toolNames.length > 1 || (toolName !== undefined && !isPluginActivityToolName(toolName)))
  ) {
    sendNotFound(res);
    return true;
  }

  if (
    faviconRequest.matched &&
    opts.config.gateway?.controlUi?.automaticallyFetchFavicons === false
  ) {
    sendNotFound(res);
    return true;
  }

  const pluginIcon = pluginId
    ? activityRequest.matched
      ? await resolveManagedPluginActivityIconSource({ config: opts.config, pluginId, toolName })
      : await resolveManagedPluginIconSources({
          config: opts.config,
          pluginId,
        })
    : undefined;
  const remoteIconUrl = catalogIconUrl
    ? (resolveManagedSetupCatalogIconUrl({
        config: opts.config,
        iconUrl: catalogIconUrl,
      }) ?? resolveClawHubCatalogIconUrl(catalogIconUrl))
    : faviconHostname
      ? `https://${faviconHostname}/favicon.ico`
      : undefined;
  if (!pluginIcon && !remoteIconUrl) {
    sendNotFound(res);
    return true;
  }
  const cacheScope = pluginId
    ? `${activityRequest.matched ? "plugin-activity" : "plugin"}:${pluginId}`
    : faviconHostname
      ? "favicon"
      : "catalog";
  const cacheKey = `${cacheScope}\0${
    Array.isArray(pluginIcon)
      ? `sources:${JSON.stringify(pluginIcon)}`
      : pluginIcon
        ? `file:${pluginIcon.rootPath}\0${pluginIcon.path}`
        : remoteIconUrl
  }`;
  const cached = readCachedIcon(cacheKey, Date.now());
  const load = () =>
    Array.isArray(pluginIcon)
      ? loadPluginIcon(pluginIcon)
      : pluginIcon
        ? loadPackageIcon({
            ...pluginIcon,
            activity: activityRequest.matched,
          })
        : faviconHostname
          ? loadLinkFavicon(faviconHostname)
          : loadCatalogIcon({ iconUrl: remoteIconUrl! });
  const icon = cached
    ? await cached.promise
    : faviconHostname &&
        linkFaviconFetchLimit.activeCount + linkFaviconFetchLimit.pendingCount >=
          LINK_FAVICON_MAX_OUTSTANDING_FETCHES
      ? null
      : await rememberIcon(
          cacheKey,
          faviconHostname ? linkFaviconFetchLimit(load) : load(),
          Date.now() + PLUGIN_ICON_CACHE_TTL_MS,
          faviconHostname ? LINK_FAVICON_NEGATIVE_CACHE_TTL_MS : undefined,
        );
  if (!icon) {
    sendNotFound(res);
    return true;
  }

  sendHttpImageResponse({
    req,
    res,
    image: icon,
    cacheControl:
      Array.isArray(pluginIcon) &&
      pluginIcon.some(
        (source) =>
          source.kind === "clawhub-release" ||
          (source.kind === "clawhub" &&
            (source.legacyRelease || source.verifiedVersion || source.publisherOnly)),
      )
        ? "private, no-cache"
        : undefined,
    filename: faviconHostname
      ? "link-favicon"
      : activityRequest.matched
        ? "plugin-activity-icon"
        : "plugin-icon",
  });
  return true;
}
