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
const MISSING_AVATAR_STORAGE_PREFIX = "openclaw.missingIdentityAvatars.v1:";
const KNOWN_AVATAR_STORAGE_MAX_BYTES = 64 * 1024;

type CachedIdentityAvatar = {
  blobUrl: string | null;
  references: number;
  settled: boolean;
  retryAt?: number;
  promise: Promise<string | null>;
};

const identityAvatarCache = new Map<string, CachedIdentityAvatar>();
let identityAvatarGeneration = 0;
let knownAvatarUrls: Set<string> | undefined;
let missingAvatarUrls: Map<string, number> | undefined;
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

function missingAvatarStorageKey(): string | null {
  const { origin, resourceBasePath } = readAvatarGatewayContext();
  const scopeOrigin = origin ?? globalThis.location?.origin ?? null;
  return scopeOrigin
    ? MISSING_AVATAR_STORAGE_PREFIX + JSON.stringify([scopeOrigin, resourceBasePath])
    : null;
}

function getSafeSessionStorage(): Storage | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

function readMissingAvatarUrls(): Map<string, number> {
  if (missingAvatarUrls) {
    return missingAvatarUrls;
  }
  missingAvatarUrls = new Map();
  const key = missingAvatarStorageKey();
  if (key) {
    try {
      const storage = getSafeSessionStorage();
      const raw = storage?.getItem(key);
      const parsed: unknown =
        raw && raw.length <= KNOWN_AVATAR_STORAGE_MAX_BYTES ? JSON.parse(raw) : null;
      if (Array.isArray(parsed) && parsed.length <= IDENTITY_AVATAR_CACHE_MAX_ENTRIES) {
        const now = Date.now();
        for (const item of parsed) {
          if (
            Array.isArray(item) &&
            typeof item[0] === "string" &&
            typeof item[1] === "number" &&
            item[1] > now
          ) {
            missingAvatarUrls.set(item[0], item[1]);
          }
        }
      } else if (raw) {
        storage?.removeItem(key);
      }
    } catch {}
  }
  return missingAvatarUrls;
}

function persistMissingAvatarUrls(): void {
  const key = missingAvatarStorageKey();
  if (!key || !missingAvatarUrls) {
    return;
  }
  try {
    const now = Date.now();
    const active = [...missingAvatarUrls.entries()]
      .filter(([, retryAt]) => retryAt > now)
      .slice(-IDENTITY_AVATAR_CACHE_MAX_ENTRIES);
    const storage = getSafeSessionStorage();
    if (!active.length) {
      storage?.removeItem(key);
      return;
    }
    const json = JSON.stringify(active);
    if (json.length <= KNOWN_AVATAR_STORAGE_MAX_BYTES) {
      storage?.setItem(key, json);
    } else {
      storage?.removeItem(key);
    }
  } catch {}
}

function recordMissingAvatarUrl(url: string, retryAt: number): void {
  const urls = readMissingAvatarUrls();
  urls.delete(url);
  urls.set(url, retryAt);
  while (urls.size > IDENTITY_AVATAR_CACHE_MAX_ENTRIES) {
    const oldest = urls.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    urls.delete(oldest);
  }
  persistMissingAvatarUrls();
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
  listen(window, "pagehide", persistKnownAvatarUrls);
}

function clearIdentityAvatarCache(): void {
  identityAvatarGeneration += 1;
  knownAvatarUrls = undefined;
  missingAvatarUrls = undefined;
  const key = knownAvatarStorageKey();
  if (key) {
    try {
      getSafeLocalStorage()?.removeItem(key);
    } catch {}
  }
  if (readAvatarGatewayContext().origin !== null) {
    const missingKey = missingAvatarStorageKey();
    if (missingKey) {
      try {
        getSafeSessionStorage()?.removeItem(missingKey);
      } catch {}
    }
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
  const cached = identityAvatarCache.get(url);
  identityAvatarCache.delete(url);
  if (cached && (cached.retryAt === undefined || Date.now() < cached.retryAt)) {
    identityAvatarCache.set(url, cached);
    return cached.blobUrl ?? (cached.retryAt === undefined ? cached.promise : null);
  }
  if (directImage && readAvatarGatewayContext().storageScope && readKnownAvatarUrls().has(url)) {
    return url;
  }
  const missingRetryAt = readMissingAvatarUrls().get(url);
  if (missingRetryAt !== undefined) {
    if (Date.now() < missingRetryAt) {
      return null;
    }
    readMissingAvatarUrls().delete(url);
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
      if (missingAvatarUrls?.delete(url)) {
        persistMissingAvatarUrls();
      }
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
        recordMissingAvatarUrl(url, entry.retryAt);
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
  const retryAt = Date.now() + IDENTITY_AVATAR_FAILURE_TTL_MS;
  identityAvatarCache.set(url, {
    blobUrl: null,
    references: 0,
    settled: true,
    retryAt,
    promise: Promise.resolve(null),
  });
  recordMissingAvatarUrl(url, retryAt);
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
