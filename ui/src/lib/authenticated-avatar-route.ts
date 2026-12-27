import { subscribeBrowserAuthRestored } from "../app/browser-http.ts";
import { fetchWithControlUiAuth } from "../app/control-ui-auth.ts";
import {
  fetchGatewayContextResource,
  readAvatarGatewayContext,
  registerAvatarGatewayReset,
} from "./identity-avatar-context.ts";
import { resolveUiTimeoutMs } from "./ui-timeouts.ts";

type AvatarRouteEntry = {
  blobUrl: string | null;
  consumers: Map<symbol, () => void>;
  controller: AbortController;
  releaseTimer: ReturnType<typeof setTimeout> | undefined;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
  retryAttempts: number;
  unavailable: boolean;
};

const AUTHENTICATED_AVATAR_FETCH_TIMEOUT_MS = 30_000;
const AUTHENTICATED_AVATAR_MAX_RETRY_AFTER_MS = 30_000;
const AUTHENTICATED_AVATAR_MAX_RETRIES = 3;
const sharedAvatarRoutes = new Map<string, AvatarRouteEntry>();

function retryAfterMs(response: Response): number | undefined {
  if (response.status !== 503) {
    return undefined;
  }
  const value = response.headers?.get("retry-after")?.trim();
  if (!value || !/^\d+$/.test(value)) {
    return undefined;
  }
  const delayMs = Number(value) * 1_000;
  return Number.isSafeInteger(delayMs) &&
    delayMs > 0 &&
    delayMs <= resolveUiTimeoutMs("ui.avatar.retry-after", AUTHENTICATED_AVATAR_MAX_RETRY_AFTER_MS)
    ? delayMs
    : undefined;
}

function deleteEntry(key: string, entry: AvatarRouteEntry) {
  if (sharedAvatarRoutes.get(key) !== entry) {
    return;
  }
  sharedAvatarRoutes.delete(key);
  if (entry.retryTimer !== undefined) {
    clearTimeout(entry.retryTimer);
    entry.retryTimer = undefined;
  }
  entry.controller.abort();
  if (entry.blobUrl) {
    URL.revokeObjectURL(entry.blobUrl);
  }
}

function releaseEntry(key: string, owner: symbol) {
  const entry = sharedAvatarRoutes.get(key);
  if (!entry) {
    return;
  }
  entry.consumers.delete(owner);
  if (entry.consumers.size > 0 || entry.releaseTimer !== undefined) {
    return;
  }
  entry.releaseTimer = setTimeout(() => {
    entry.releaseTimer = undefined;
    if (sharedAvatarRoutes.get(key) !== entry || entry.consumers.size > 0) {
      return;
    }
    deleteEntry(key, entry);
  }, 0);
}

async function fetchAvatarRoute(
  key: string,
  url: string,
  authTokens: readonly string[],
  retryUnavailable: boolean,
  entry: AvatarRouteEntry,
  gatewayContext = false,
) {
  entry.unavailable = false;
  const timeout = setTimeout(
    () => entry.controller.abort(),
    resolveUiTimeoutMs(
      "ui.avatar.authenticated-fetch",
      gatewayContext ? 5_000 : AUTHENTICATED_AVATAR_FETCH_TIMEOUT_MS,
    ),
  );
  let blobUrl: string | null = null;
  let notFound = false;
  let retryDelayMs: number | undefined;
  try {
    const response = gatewayContext
      ? await fetchGatewayContextResource(url, entry.controller.signal)
      : await fetchWithControlUiAuth(
          url,
          { signal: entry.controller.signal },
          authTokens,
          () => true,
        );
    if (response.ok) {
      blobUrl = URL.createObjectURL(await response.blob());
    } else {
      void response.body?.cancel().catch(() => undefined);
      notFound = response.status === 404;
      entry.unavailable = retryUnavailable && response.status === 503;
      retryDelayMs = entry.unavailable ? retryAfterMs(response) : undefined;
    }
  } catch {
  } finally {
    clearTimeout(timeout);
  }

  if (sharedAvatarRoutes.get(key) !== entry) {
    if (blobUrl) {
      URL.revokeObjectURL(blobUrl);
    }
    return;
  }
  if (!blobUrl) {
    if (notFound) {
      return;
    }
    if (entry.unavailable && entry.consumers.size > 0) {
      if (retryDelayMs !== undefined && entry.retryAttempts < AUTHENTICATED_AVATAR_MAX_RETRIES) {
        entry.retryAttempts += 1;
        entry.retryTimer = setTimeout(() => {
          entry.retryTimer = undefined;
          if (sharedAvatarRoutes.get(key) !== entry || entry.consumers.size === 0) {
            return;
          }
          entry.controller = new AbortController();
          void fetchAvatarRoute(key, url, authTokens, retryUnavailable, entry, gatewayContext);
        }, retryDelayMs);
      }
      return;
    }
    deleteEntry(key, entry);
    return;
  }
  entry.unavailable = false;
  entry.blobUrl = blobUrl;
  for (const update of entry.consumers.values()) {
    update();
  }
}

export class AuthenticatedAvatarRouteLoader {
  private readonly owner = Symbol("authenticated-avatar-route-owner");
  private keys = new Set<string>();
  private connected = false;
  private stopAuthRecovery?: () => void;
  private stopGatewayReset?: () => void;
  private readonly onUpdate = () => {
    if (this.connected) {
      this.changed();
    }
  };

  constructor(
    private readonly changed: () => void,
    private readonly options: { retryUnavailable?: boolean; gatewayContext?: boolean } = {},
  ) {}

  connect() {
    this.connected = true;
    if (this.options.gatewayContext) {
      this.stopGatewayReset ??= registerAvatarGatewayReset(() => {
        for (const key of this.keys) {
          const entry = sharedAvatarRoutes.get(key);
          if (entry) {
            deleteEntry(key, entry);
          }
        }
        this.keys.clear();
        this.onUpdate();
      });
    }
    this.stopAuthRecovery ??= subscribeBrowserAuthRestored(() => {
      for (const key of this.keys) {
        const entry = sharedAvatarRoutes.get(key);
        if (entry?.unavailable && entry.retryTimer === undefined) {
          deleteEntry(key, entry);
        }
      }
      this.onUpdate();
    });
    this.changed();
  }

  disconnect() {
    this.connected = false;
    this.stopAuthRecovery?.();
    this.stopAuthRecovery = undefined;
    this.stopGatewayReset?.();
    this.stopGatewayReset = undefined;
    this.reset();
  }

  reset() {
    for (const key of this.keys) {
      releaseEntry(key, this.owner);
    }
    this.keys.clear();
  }

  withActiveRoutes<T>(render: () => T): T {
    const previousKeys = this.keys;
    this.keys = new Set();
    try {
      return render();
    } finally {
      for (const key of previousKeys) {
        if (!this.keys.has(key)) {
          releaseEntry(key, this.owner);
        }
      }
    }
  }

  resolve(url: string, authTokens: readonly string[] = [], cacheScope = ""): string | null {
    const gatewayContext = this.options.gatewayContext === true;
    if (!url.startsWith("/")) {
      return gatewayContext ? null : url;
    }
    if (!this.connected) {
      return null;
    }
    const context = gatewayContext ? readAvatarGatewayContext() : null;
    const routeUrl = context
      ? new URL(context.resourceBasePath + url, context.origin ?? globalThis.location.origin).href
      : url;
    const routeTokens = context?.authTokens ?? authTokens;
    const routeScope = context
      ? JSON.stringify([context.origin, context.resourceBasePath, context.storageScope])
      : cacheScope;
    const retryUnavailable = this.options.retryUnavailable === true;
    const key = JSON.stringify([
      gatewayContext,
      retryUnavailable,
      routeTokens,
      routeScope,
      routeUrl,
    ]);
    let entry = sharedAvatarRoutes.get(key);
    if (!entry) {
      entry = {
        blobUrl: null,
        consumers: new Map(),
        controller: new AbortController(),
        releaseTimer: undefined,
        retryTimer: undefined,
        retryAttempts: 0,
        unavailable: false,
      };
      sharedAvatarRoutes.set(key, entry);
      void fetchAvatarRoute(key, routeUrl, routeTokens, retryUnavailable, entry, gatewayContext);
    }
    if (entry.releaseTimer !== undefined) {
      clearTimeout(entry.releaseTimer);
      entry.releaseTimer = undefined;
    }
    entry.consumers.set(this.owner, this.onUpdate);
    this.keys.add(key);
    return entry.blobUrl;
  }
}
