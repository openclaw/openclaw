import { isStringArray } from "@openclaw/normalization-core/record-coerce";
import {
  AVATAR_MAX_BYTES,
  isAvatarImageMimeType,
  isRenderableAvatarImageDataUrl,
} from "../../../src/shared/avatar-limits.js";
import { getSafeLocalStorage } from "../local-storage.ts";
import {
  fetchGatewayContextResource,
  readAvatarGatewayContext,
  registerAvatarGatewayReset,
} from "./identity-avatar-context.ts";
import { resolveTrustedAvatarUrl } from "./identity-avatar.ts";
import { listen } from "./reactive/listener.ts";

const IDENTITY_AVATAR_CACHE_MAX_ENTRIES = 128;
const IDENTITY_AVATAR_FETCH_TIMEOUT_MS = 30_000;
const IDENTITY_AVATAR_FAILURE_TTL_MS = 60_000;
const KNOWN_AVATAR_STORAGE_PREFIX = "openclaw.identityAvatars.v1:";
const FAILED_AVATAR_STORAGE_PREFIX = "openclaw.failedIdentityAvatars.v1:";
const KNOWN_AVATAR_STORAGE_MAX_BYTES = 64 * 1024;

type CachedIdentityAvatar = {
  blobUrl: string | null;
  references: number;
  settled: boolean;
  retryAt?: number;
  notFound?: boolean;
  promise: Promise<string | null>;
};

const identityAvatarCache = new Map<string, CachedIdentityAvatar>();
let identityAvatarGeneration = 0;
let knownAvatarUrls: Set<string> | undefined;
let failedAvatarsRestored = false;
let pendingAvatarTurn: Promise<void> | undefined;

function nextAvatarTurn(): Promise<void> {
  return (pendingAvatarTurn ??= new Promise<void>((resolve) => {
    setTimeout(() => {
      pendingAvatarTurn = undefined;
      resolve();
    }, 0);
  }));
}

function knownAvatarStorageKey(): string | null {
  const { origin, resourceBasePath, storageScope } = readAvatarGatewayContext();
  return origin && storageScope
    ? KNOWN_AVATAR_STORAGE_PREFIX + JSON.stringify([origin, resourceBasePath, storageScope])
    : null;
}

function failedAvatar(retryAt: number): CachedIdentityAvatar {
  return {
    blobUrl: null,
    references: 0,
    settled: true,
    retryAt,
    promise: Promise.resolve(null),
  };
}

function failedAvatarStorageKey(): string {
  const { origin, resourceBasePath } = readAvatarGatewayContext();
  return FAILED_AVATAR_STORAGE_PREFIX + JSON.stringify([origin, resourceBasePath]);
}

function restoreFailedAvatars(): void {
  if (failedAvatarsRestored) {
    return;
  }
  failedAvatarsRestored = true;
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(failedAvatarStorageKey()) ?? "[]");
    for (const [url, retryAt] of Array.isArray(stored) ? stored : []) {
      if (typeof url === "string" && typeof retryAt === "number" && !identityAvatarCache.has(url)) {
        identityAvatarCache.set(url, { ...failedAvatar(retryAt), notFound: true });
      }
    }
  } catch {}
}

function persistFailedAvatars(): void {
  try {
    sessionStorage.setItem(
      failedAvatarStorageKey(),
      JSON.stringify(
        [...identityAvatarCache].flatMap(([url, { notFound, retryAt }]) =>
          notFound ? [[url, retryAt]] : [],
        ),
      ),
    );
  } catch {}
}

function readKnownAvatarUrls(): Set<string> {
  if (knownAvatarUrls) {
    return knownAvatarUrls;
  }
  knownAvatarUrls = new Set();
  const key = knownAvatarStorageKey();
  if (key) {
    try {
      const storage = getSafeLocalStorage();
      const raw = storage?.getItem(key);
      const urls: unknown =
        raw && raw.length <= KNOWN_AVATAR_STORAGE_MAX_BYTES ? JSON.parse(raw) : null;
      if (isStringArray(urls) && urls.length <= IDENTITY_AVATAR_CACHE_MAX_ENTRIES) {
        knownAvatarUrls = new Set(urls);
      } else if (raw) {
        storage?.removeItem(key);
      }
    } catch {}
  }
  return knownAvatarUrls;
}

function persistKnownAvatarUrls(): void {
  const key = knownAvatarStorageKey();
  if (!key || !knownAvatarUrls) {
    return;
  }
  try {
    const json = JSON.stringify([...knownAvatarUrls]);
    const storage = getSafeLocalStorage();
    if (json.length <= KNOWN_AVATAR_STORAGE_MAX_BYTES) {
      storage?.setItem(key, json);
    } else {
      storage?.removeItem(key);
    }
  } catch {}
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  listen(window, "pagehide", () => {
    persistKnownAvatarUrls();
    persistFailedAvatars();
  });
}

function clearIdentityAvatarCache(): void {
  identityAvatarGeneration += 1;
  knownAvatarUrls = undefined;
  failedAvatarsRestored = false;
  try {
    sessionStorage.removeItem(failedAvatarStorageKey());
  } catch {}
  const key = knownAvatarStorageKey();
  if (key) {
    try {
      getSafeLocalStorage()?.removeItem(key);
    } catch {}
  }
  for (const entry of identityAvatarCache.values()) {
    if (entry.blobUrl) {
      URL.revokeObjectURL(entry.blobUrl);
    }
  }
  identityAvatarCache.clear();
}

registerAvatarGatewayReset(clearIdentityAvatarCache);

function trimIdentityAvatarCache(): void {
  for (const [key, entry] of identityAvatarCache) {
    if (identityAvatarCache.size <= IDENTITY_AVATAR_CACHE_MAX_ENTRIES) {
      break;
    }
    if (!entry.settled || entry.references > 0) {
      continue;
    }
    identityAvatarCache.delete(key);
    if (entry.blobUrl) {
      URL.revokeObjectURL(entry.blobUrl);
    }
  }
}

function loadIdentityAvatar(
  url: string,
  directImage: boolean,
): string | Promise<string | null> | null {
  restoreFailedAvatars();
  const cached = identityAvatarCache.get(url);
  identityAvatarCache.delete(url);
  if (cached && (cached.retryAt === undefined || Date.now() < cached.retryAt)) {
    identityAvatarCache.set(url, cached);
    return cached.blobUrl ?? (cached.retryAt === undefined ? cached.promise : null);
  }
  if (directImage && readAvatarGatewayContext().storageScope && readKnownAvatarUrls().has(url)) {
    return url;
  }

  const entry: CachedIdentityAvatar = {
    blobUrl: null,
    references: 0,
    settled: false,
    promise: Promise.resolve(null),
  };
  entry.promise = (async () => {
    try {
      await nextAvatarTurn();
      if (identityAvatarCache.get(url) !== entry) {
        return null;
      }
      const response = await fetchGatewayContextResource(url, IDENTITY_AVATAR_FETCH_TIMEOUT_MS);
      if (!response.ok) {
        entry.notFound = response.status === 404;
        return null;
      }
      const blob = await response.blob();
      if (blob.size === 0 || blob.size > AVATAR_MAX_BYTES || !isAvatarImageMimeType(blob.type)) {
        return null;
      }
      const blobUrl = URL.createObjectURL(blob);
      if (identityAvatarCache.get(url) !== entry) {
        URL.revokeObjectURL(blobUrl);
        return null;
      }
      entry.blobUrl = blobUrl;
      if (directImage) {
        const urls = readKnownAvatarUrls();
        urls.add(url);
        const oldest = urls.values().next().value;
        if (urls.size > IDENTITY_AVATAR_CACHE_MAX_ENTRIES && oldest !== undefined) {
          urls.delete(oldest);
        }
      }
      trimIdentityAvatarCache();
      return blobUrl;
    } catch {
      return null;
    } finally {
      if (!entry.blobUrl && identityAvatarCache.get(url) === entry) {
        entry.settled = true;
        entry.retryAt = Date.now() + IDENTITY_AVATAR_FAILURE_TTL_MS;
        trimIdentityAvatarCache();
      }
    }
  })();
  identityAvatarCache.set(url, entry);
  trimIdentityAvatarCache();
  return entry.promise;
}

export function resolveAvatarImageUrl(
  value: string,
  unmanagedUrl: string | null = null,
): string | Promise<string | null> | null {
  const { authTokens, origin, resourceBasePath } = readAvatarGatewayContext();
  const trusted = resolveTrustedAvatarUrl(value, origin, resourceBasePath);
  if (!trusted) {
    return unmanagedUrl;
  }
  if (!origin && !authTokens.length) {
    return trusted;
  }
  return loadIdentityAvatar(
    trusted,
    !authTokens.length && origin !== null && origin === globalThis.location?.origin,
  );
}

export function readCachedAvatarImageUrl(value: string): string | null {
  if (isRenderableAvatarImageDataUrl(value)) {
    return value;
  }
  if (value.startsWith("blob:")) {
    for (const entry of identityAvatarCache.values()) {
      if (entry.blobUrl === value) {
        return value;
      }
    }
    return null;
  }
  const { authTokens, origin, resourceBasePath, storageScope } = readAvatarGatewayContext();
  const trusted = resolveTrustedAvatarUrl(value, origin, resourceBasePath);
  if (!trusted) {
    return null;
  }
  const cached = identityAvatarCache.get(trusted);
  if (cached) {
    return cached.retryAt === undefined ? cached.blobUrl : null;
  }
  return !authTokens.length &&
    origin !== null &&
    origin === globalThis.location?.origin &&
    storageScope &&
    readKnownAvatarUrls().has(trusted)
    ? trusted
    : null;
}

export function recordAvatarImageError(value: string | Promise<string | null> | null): void {
  if (!value) {
    return;
  }
  const url =
    typeof value === "string" && knownAvatarUrls?.has(value)
      ? value
      : [...identityAvatarCache].find(
          ([, entry]) => entry.promise === value || entry.blobUrl === value,
        )?.[0];
  if (!url || !knownAvatarUrls?.delete(url) || identityAvatarCache.has(url)) {
    return;
  }
  identityAvatarCache.set(url, failedAvatar(Date.now() + IDENTITY_AVATAR_FAILURE_TTL_MS));
  trimIdentityAvatarCache();
}

export function retainAvatarImageUrl(value: string | Promise<string | null> | null): () => void {
  const entry = value
    ? [...identityAvatarCache.values()].find(
        (item) => item.blobUrl === value || item.promise === value,
      )
    : undefined;
  if (!entry) {
    return () => undefined;
  }
  entry.references += 1;
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    entry.references -= 1;
    entry.settled = true;
    trimIdentityAvatarCache();
  };
}

export function createIdentityAvatars() {
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  let connected = false;
  const routes = new Map<
    string,
    { url: string | null; result: string | Promise<string | null> | null; release?: () => void }
  >();
  let activeRoutes: Set<string> | null = null;
  let generation = identityAvatarGeneration;
  function clearRoutes() {
    for (const route of routes.values()) {
      route.release?.();
    }
    routes.clear();
  }
  function disconnect() {
    connected = false;
    clearRoutes();
  }
  return {
    connect() {
      connected = true;
      notify();
      return disconnect;
    },
    disconnect,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    withActiveRoutes<T>(render: () => T): T {
      activeRoutes = new Set();
      try {
        return render();
      } finally {
        for (const [key, route] of routes) {
          if (!activeRoutes.has(key)) {
            route.release?.();
            routes.delete(key);
          }
        }
        activeRoutes = null;
      }
    },
    imageErrorHandler(value: string): () => void {
      const route = routes.get(value);
      return () => {
        if (
          !route?.url ||
          !connected ||
          generation !== identityAvatarGeneration ||
          routes.get(value) !== route
        ) {
          return;
        }
        recordAvatarImageError(route.result);
        route.url = null;
        notify();
      };
    },
    resolve(value: string): string | null {
      if (!connected) {
        return null;
      }
      if (generation !== identityAvatarGeneration) {
        clearRoutes();
        generation = identityAvatarGeneration;
      }
      activeRoutes?.add(value);
      const result = value.startsWith("/") ? resolveAvatarImageUrl(value) : value;
      const cached = routes.get(value);
      if (cached && cached.result === result) {
        return cached.url;
      }
      const route: { url: string | null; result: typeof result; release?: () => void } = {
        url: value,
        result,
        release: retainAvatarImageUrl(result),
      };
      routes.set(value, route);
      const apply = (url: string | null) => {
        if (generation !== identityAvatarGeneration || routes.get(value) !== route) {
          route.release?.();
          return;
        }
        route.url = url;
      };
      if (typeof result === "string" || result === null) {
        apply(result);
      } else {
        void result.then((url) => {
          apply(url);
          if (connected && routes.get(value) === route) {
            notify();
          }
        });
      }
      cached?.release?.();
      return route.url;
    },
  };
}

export type IdentityAvatars = ReturnType<typeof createIdentityAvatars>;
