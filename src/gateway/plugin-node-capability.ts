import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  asDateTimestampMs,
  asPositiveSafeInteger,
  isFutureDateTimestampMs,
  resolveExpiresAtMsFromDurationMs,
} from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ConnectParams } from "../../packages/gateway-protocol/src/schema/frames.js";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/version.js";
import { safeEqualSecret } from "../security/secret-equal.js";
import {
  invalidateGatewayPolicyClient,
  type GatewayPolicyClient,
} from "./server/ws-policy-close.js";

export const PLUGIN_NODE_CAPABILITY_PATH_PREFIX = "/__openclaw__/cap";
const PLUGIN_NODE_CAPABILITY_QUERY_PARAM = "oc_cap";
export const DEFAULT_PLUGIN_NODE_CAPABILITY_TTL_MS = 10 * 60_000;

export type PluginNodeCapabilitySurface = {
  surface: string;
  ttlMs?: number;
  scopeKey?: string;
};

export type PluginNodeCapabilityClient = {
  invalidated?: boolean;
  pluginSurfaceBaseUrl?: string;
  pluginSurfaceUrls?: Record<string, string>;
  pluginNodeCapabilitySurfaces?: Record<string, PluginNodeCapabilitySurface>;
  pluginNodeCapabilities?: Record<string, { capability: string; expiresAtMs: number }>;
};

function prepareClientPluginNodeCapabilities(params: {
  client: PluginNodeCapabilityClient;
  surfaces: readonly PluginNodeCapabilitySurface[];
  changedPluginIds: ReadonlySet<string>;
  allowedSurfaces?: ReadonlySet<string>;
}): () => void {
  const client: PluginNodeCapabilityClient = {
    invalidated: params.client.invalidated,
    pluginSurfaceBaseUrl: params.client.pluginSurfaceBaseUrl,
    pluginSurfaceUrls: { ...params.client.pluginSurfaceUrls },
    pluginNodeCapabilities: { ...params.client.pluginNodeCapabilities },
  };
  const surfaces = indexPluginNodeCapabilitySurfaces(
    params.surfaces.filter(
      (surface) => !params.allowedSurfaces || params.allowedSurfaces.has(surface.surface),
    ),
  );
  const previousSurfaces = params.client.pluginNodeCapabilitySurfaces ?? {};
  for (const [id, previous] of Object.entries(previousSurfaces)) {
    const next = surfaces[id];
    if (
      !next ||
      next.scopeKey !== previous.scopeKey ||
      [...params.changedPluginIds].some((pluginId) => previous.scopeKey?.startsWith(`${pluginId}:`))
    ) {
      const key = resolvePluginNodeCapabilityStorageKey(previous);
      if (key) {
        delete client.pluginNodeCapabilities?.[key];
      }
      delete client.pluginSurfaceUrls?.[id];
    }
  }
  client.pluginNodeCapabilitySurfaces = surfaces;
  for (const surface of Object.values(surfaces)) {
    if (
      client.invalidated ||
      !client.pluginSurfaceBaseUrl ||
      client.pluginSurfaceUrls?.[surface.surface]
    ) {
      continue;
    }
    const capability = mintPluginNodeCapabilityToken();
    const expiresAtMs = resolvePluginNodeCapabilityExpiresAtMs(surface);
    const url = buildPluginNodeCapabilityScopedHostUrl(client.pluginSurfaceBaseUrl, capability);
    if (expiresAtMs === undefined || !url) {
      continue;
    }
    (client.pluginSurfaceUrls ??= {})[surface.surface] = url;
    setClientPluginNodeCapability({ client, surface, capability, expiresAtMs });
  }
  return () => {
    params.client.pluginNodeCapabilitySurfaces = client.pluginNodeCapabilitySurfaces;
    params.client.pluginNodeCapabilities = client.pluginNodeCapabilities;
    params.client.pluginSurfaceUrls = client.pluginSurfaceUrls;
  };
}

export function indexPluginNodeCapabilitySurfaces(
  surfaces: readonly PluginNodeCapabilitySurface[],
): Record<string, PluginNodeCapabilitySurface> {
  const indexed: Record<string, PluginNodeCapabilitySurface> = {};
  for (const entry of surfaces) {
    const surface = normalizeOptionalString(entry.surface);
    if (!surface) {
      continue;
    }
    const existing = indexed[surface];
    const next = { ...entry, surface };
    if (
      !existing ||
      resolvePluginNodeCapabilityTtlMs(next) < resolvePluginNodeCapabilityTtlMs(existing)
    ) {
      indexed[surface] = next;
    }
  }
  return indexed;
}

export function reconcileClientPluginNodeCapabilities(
  client: PluginNodeCapabilityClient & GatewayPolicyClient & { connect: ConnectParams },
  surfaces: Record<string, PluginNodeCapabilitySurface>,
  close?: () => void,
): boolean {
  if (
    client.connect.role !== "node" ||
    (client.connect.maxProtocol < PROTOCOL_VERSION
      ? isDeepStrictEqual(client.pluginNodeCapabilitySurfaces ?? {}, surfaces)
      : [...(client.connect.caps ?? []), ...Object.keys(client.pluginSurfaceUrls ?? {})].every(
          (surface) =>
            isDeepStrictEqual(client.pluginNodeCapabilitySurfaces?.[surface], surfaces[surface]),
        ))
  ) {
    return true;
  }
  invalidateGatewayPolicyClient(client, {
    reason: "plugin-node-capabilities-changed",
    code: 1012,
    message: "node capabilities changed",
    close,
  });
  return false;
}

export function preparePluginNodeCapabilityPublication(
  clients: Iterable<Parameters<typeof reconcileClientPluginNodeCapabilities>[0]>,
  surfaces: readonly PluginNodeCapabilitySurface[],
  changedPluginIds: ReadonlySet<string>,
): () => void {
  const indexed = indexPluginNodeCapabilitySurfaces(surfaces);
  const publications = [...clients].map((client) =>
    prepareClientPluginNodeCapabilities({
      client,
      surfaces,
      changedPluginIds,
      ...(client.connect.role === "node"
        ? { allowedSurfaces: new Set(client.connect.caps ?? []) }
        : {}),
    }),
  );
  return () => {
    for (const client of clients) {
      reconcileClientPluginNodeCapabilities(client, indexed);
    }
    for (const publish of publications) {
      publish();
    }
  };
}

export type NormalizedPluginNodeCapabilityUrl = {
  pathname: string;
  capability?: string;
  rewrittenUrl?: string;
  scopedPath: boolean;
  malformedScopedPath: boolean;
};

function resolvePluginNodeCapabilityStorageKey(surface: PluginNodeCapabilitySurface) {
  const normalizedSurface = normalizeOptionalString(surface.surface);
  if (!normalizedSurface) {
    return undefined;
  }
  const scopeKey = surface.scopeKey?.trim();
  return scopeKey ? `${normalizedSurface}\0${scopeKey}` : normalizedSurface;
}

export function resolvePluginNodeCapabilityTtlMs(surface: PluginNodeCapabilitySurface) {
  return asPositiveSafeInteger(surface.ttlMs) ?? DEFAULT_PLUGIN_NODE_CAPABILITY_TTL_MS;
}

export function resolvePluginNodeCapabilityExpiresAtMs(
  surface: PluginNodeCapabilitySurface,
  nowMs: number = Date.now(),
): number | undefined {
  return resolveExpiresAtMsFromDurationMs(resolvePluginNodeCapabilityTtlMs(surface), { nowMs });
}

export function mintPluginNodeCapabilityToken(): string {
  return randomBytes(18).toString("base64url");
}

export function buildPluginNodeCapabilityScopedHostUrl(
  baseUrl: string,
  capability: string,
): string | undefined {
  const normalizedCapability = normalizeOptionalString(capability);
  if (!normalizedCapability) {
    return undefined;
  }
  try {
    const url = new URL(baseUrl);
    const trimmedPath = url.pathname.replace(/\/+$/, "");
    const prefix = `${PLUGIN_NODE_CAPABILITY_PATH_PREFIX}/${encodeURIComponent(normalizedCapability)}`;
    url.pathname = `${trimmedPath}${prefix}`;
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return undefined;
  }
}

function replacePluginNodeCapabilityInScopedHostUrl(
  scopedUrl: string,
  capability: string,
): string | undefined {
  const normalizedCapability = normalizeOptionalString(capability);
  if (!normalizedCapability) {
    return undefined;
  }
  try {
    const url = new URL(scopedUrl);
    const prefix = `${PLUGIN_NODE_CAPABILITY_PATH_PREFIX}/`;
    const markerStart = url.pathname.indexOf(prefix);
    if (markerStart < 0) {
      return buildPluginNodeCapabilityScopedHostUrl(scopedUrl, normalizedCapability);
    }
    const capabilityStart = markerStart + prefix.length;
    const nextSlashIndex = url.pathname.indexOf("/", capabilityStart);
    const capabilityEnd = nextSlashIndex >= 0 ? nextSlashIndex : url.pathname.length;
    if (capabilityEnd <= capabilityStart) {
      return undefined;
    }
    url.pathname =
      url.pathname.slice(0, capabilityStart) +
      encodeURIComponent(normalizedCapability) +
      url.pathname.slice(capabilityEnd);
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return undefined;
  }
}

function pluginNodeCapabilityFromScopedHostUrl(rawUrl: string): string | undefined {
  try {
    const pathname = new URL(rawUrl).pathname;
    const prefix = `${PLUGIN_NODE_CAPABILITY_PATH_PREFIX}/`;
    const markerStart = pathname.indexOf(prefix);
    if (markerStart < 0) {
      return undefined;
    }
    const capabilityStart = markerStart + prefix.length;
    const nextSlashIndex = pathname.indexOf("/", capabilityStart);
    const capabilityEnd = nextSlashIndex >= 0 ? nextSlashIndex : pathname.length;
    if (capabilityEnd <= capabilityStart) {
      return undefined;
    }
    return normalizeOptionalString(
      decodeURIComponent(pathname.slice(capabilityStart, capabilityEnd)),
    );
  } catch {
    return undefined;
  }
}

export function pluginNodeCapabilityScopedHostUrlsConflict(first: string, second: string): boolean {
  const firstCapability = pluginNodeCapabilityFromScopedHostUrl(first);
  const secondCapability = pluginNodeCapabilityFromScopedHostUrl(second);
  return Boolean(
    firstCapability && secondCapability && !safeEqualSecret(firstCapability, secondCapability),
  );
}

export function hasAuthorizedClientPluginNodeCapabilityUrl(params: {
  client: PluginNodeCapabilityClient;
  surface: PluginNodeCapabilitySurface;
  url: string;
}): boolean {
  const storageKey = resolvePluginNodeCapabilityStorageKey(params.surface);
  const capability = pluginNodeCapabilityFromScopedHostUrl(params.url);
  if (!storageKey || !capability) {
    return false;
  }
  const entry = params.client.pluginNodeCapabilities?.[storageKey];
  return Boolean(
    entry &&
    isFutureDateTimestampMs(entry.expiresAtMs) &&
    safeEqualSecret(entry.capability, capability),
  );
}

export function normalizePluginNodeCapabilityScopedUrl(
  rawUrl: string,
): NormalizedPluginNodeCapabilityUrl {
  const url = URL.parse(rawUrl, "http://localhost");
  if (!url) {
    return {
      pathname: "/",
      scopedPath: false,
      malformedScopedPath: true,
    };
  }
  const prefix = `${PLUGIN_NODE_CAPABILITY_PATH_PREFIX}/`;
  const scopedPath = url.pathname.startsWith(prefix);
  let malformedScopedPath = false;
  let capabilityFromPath: string | undefined;
  let rewrittenUrl: string | undefined;

  if (scopedPath) {
    const remainder = url.pathname.slice(prefix.length);
    const slashIndex = remainder.indexOf("/");
    if (slashIndex <= 0) {
      malformedScopedPath = true;
    } else {
      const encodedCapability = remainder.slice(0, slashIndex);
      const canonicalPath = remainder.slice(slashIndex);
      let decoded: string | undefined;
      try {
        decoded = decodeURIComponent(encodedCapability);
      } catch {
        malformedScopedPath = true;
      }
      capabilityFromPath = normalizeOptionalString(decoded);
      if (!capabilityFromPath || /^\/(?:\/|%2f|%5c)/i.test(canonicalPath)) {
        malformedScopedPath = true;
      } else {
        url.pathname = canonicalPath;
        url.searchParams.set(PLUGIN_NODE_CAPABILITY_QUERY_PARAM, capabilityFromPath);
        rewrittenUrl = `${url.pathname}${url.search}`;
      }
    }
  }

  const capability =
    capabilityFromPath ??
    normalizeOptionalString(url.searchParams.get(PLUGIN_NODE_CAPABILITY_QUERY_PARAM));
  return {
    pathname: url.pathname,
    capability,
    rewrittenUrl,
    scopedPath,
    malformedScopedPath,
  };
}

export function setClientPluginNodeCapability(params: {
  client: PluginNodeCapabilityClient;
  surface: PluginNodeCapabilitySurface;
  capability: string;
  expiresAtMs: number;
}) {
  const surface = normalizeOptionalString(params.surface.surface);
  const storageKey = resolvePluginNodeCapabilityStorageKey(params.surface);
  const expiresAtMs = asDateTimestampMs(params.expiresAtMs);
  if (!surface || !storageKey || expiresAtMs === undefined) {
    return;
  }
  params.client.pluginNodeCapabilities ??= {};
  params.client.pluginNodeCapabilities[storageKey] = {
    capability: params.capability,
    expiresAtMs,
  };
}

export function refreshClientPluginNodeCapability(params: {
  client: PluginNodeCapabilityClient;
  surface: PluginNodeCapabilitySurface;
}) {
  const surface = normalizeOptionalString(params.surface.surface);
  if (!surface) {
    return undefined;
  }
  const existingUrl = params.client.pluginSurfaceUrls?.[surface];
  if (!existingUrl) {
    return undefined;
  }
  const capabilitySurface = params.client.pluginNodeCapabilitySurfaces?.[surface] ?? params.surface;
  const capability = mintPluginNodeCapabilityToken();
  const nowMs = Date.now();
  const expiresAtMs = resolvePluginNodeCapabilityExpiresAtMs(capabilitySurface, nowMs);
  if (expiresAtMs === undefined) {
    return undefined;
  }
  const scopedUrl = replacePluginNodeCapabilityInScopedHostUrl(existingUrl, capability);
  if (!scopedUrl) {
    return undefined;
  }
  params.client.pluginSurfaceUrls ??= {};
  params.client.pluginSurfaceUrls[surface] = scopedUrl;
  setClientPluginNodeCapability({
    client: params.client,
    surface: capabilitySurface,
    capability,
    expiresAtMs,
  });
  return {
    surface,
    capability,
    expiresAtMs,
    scopedUrl,
  };
}

export function hasAuthorizedPluginNodeCapability(params: {
  clients: Iterable<PluginNodeCapabilityClient>;
  surface: PluginNodeCapabilitySurface;
  capability: string;
}) {
  const surface = normalizeOptionalString(params.surface.surface);
  const storageKey = resolvePluginNodeCapabilityStorageKey(params.surface);
  if (!surface || !storageKey) {
    return false;
  }
  const nowMs = Date.now();
  const nextExpiresAtMs = resolvePluginNodeCapabilityExpiresAtMs(params.surface, nowMs);
  if (nextExpiresAtMs === undefined) {
    return false;
  }
  for (const client of params.clients) {
    if (client.invalidated) {
      continue;
    }
    const entry = client.pluginNodeCapabilities?.[storageKey];
    if (!entry || !isFutureDateTimestampMs(entry.expiresAtMs, { nowMs })) {
      continue;
    }
    if (safeEqualSecret(entry.capability, params.capability)) {
      entry.expiresAtMs = nextExpiresAtMs;
      return true;
    }
  }
  return false;
}
