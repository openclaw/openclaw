import { resolveGlobalMap } from "openclaw/plugin-sdk/global-singleton";
import {
  asNullableRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type { BrowserSessionTabAuthority } from "./browser-runtime-state.js";
import type { BrowserTabOwnership } from "./browser/client.types.js";
import { resolveBrowserSessionKey } from "./browser/session-tab-identity.js";
import type * as sessionTabRegistry from "./browser/session-tab-registry.js";
import {
  browserSessionTabRouteKey,
  type BrowserSessionTabRoute,
} from "./browser/session-tab-route.js";

type SessionTabRegistry = Pick<
  typeof sessionTabRegistry,
  "trackSessionBrowserTab" | "touchSessionBrowserTab" | "untrackSessionBrowserTab"
>;

// The tab each session last used, per route and profile: the session-scoped
// counterpart of the profile's last tab, so concurrent sessions on one profile
// keep their own default target. Process-local like the profile's last tab; a
// restart or eviction falls back to the profile default.
const MAX_SESSION_CURRENT_TABS = 1_000;
const sessionCurrentTabs = () =>
  resolveGlobalMap<string, string>(Symbol.for("openclaw.browser.session-current-tab"));

function rememberSessionCurrentTab(key: string, targetId: string) {
  const tabs = sessionCurrentTabs();
  tabs.delete(key);
  tabs.set(key, targetId);
  for (const oldest of tabs.keys()) {
    if (tabs.size <= MAX_SESSION_CURRENT_TABS) {
      break;
    }
    tabs.delete(oldest);
  }
}

function readOpenedTab(result: unknown) {
  const opened = asNullableRecord(result);
  if (!opened) {
    return { aliases: [] };
  }
  const targetId = normalizeOptionalString(opened.targetId);
  const aliases = [
    targetId,
    normalizeOptionalString(opened.tabId),
    normalizeOptionalString(opened.label),
    normalizeOptionalString(opened.suggestedTargetId),
  ].filter((alias): alias is string => Boolean(alias));
  const profile = normalizeOptionalString(opened.resolvedProfile);
  const rawOwnership =
    opened.ownership && typeof opened.ownership === "object"
      ? (opened.ownership as BrowserTabOwnership)
      : undefined;
  // Older browser hosts do not return resolvedProfile. Their durable fingerprint
  // cannot prove which configured profile owns the tab, so keep that tab volatile.
  const ownership = rawOwnership?.status === "durable" && !profile ? undefined : rawOwnership;
  return { targetId, aliases: [...new Set(aliases)], profile, ownership };
}

export function createBrowserToolSessionTabs(params: {
  agentId?: string;
  sessionKey?: string;
  requestedProfile?: string;
  defaultProfile: string;
  baseUrl?: string;
  nodeRoute?: Extract<BrowserSessionTabRoute, { kind: "node-proxy" }>;
  routeProfile?: () => string | undefined;
  isHostFallbackActive?: () => boolean;
  registry: SessionTabRegistry;
  authority?: BrowserSessionTabAuthority;
}) {
  const sessionKey = resolveBrowserSessionKey(params.sessionKey, params.agentId);
  if (params.sessionKey?.trim() && !sessionKey) {
    throw new Error(
      "Browser tab ownership requires an agent-qualified session key or an explicit agent id.",
    );
  }
  const trackedRoute = (): BrowserSessionTabRoute =>
    params.nodeRoute && !params.isHostFallbackActive?.()
      ? params.nodeRoute
      : { kind: "browser-control", ...(params.baseUrl ? { baseUrl: params.baseUrl } : {}) };
  const trackedProfile = (route: BrowserSessionTabRoute) =>
    route.kind === "node-proxy"
      ? (params.routeProfile?.() ?? params.requestedProfile)
      : route.baseUrl && !params.requestedProfile
        ? undefined
        : (params.requestedProfile ?? params.defaultProfile);
  const identity = (targetId: string) => {
    const route = trackedRoute();
    return {
      sessionKey,
      targetId,
      route,
      profile: trackedProfile(route),
      ...(params.authority ? { authority: params.authority } : {}),
    };
  };
  // Keyed by the requested profile: a node resolves its default profile only
  // during dispatch, and the key must match before and after it.
  const routeProfileKey = () => {
    const route = trackedRoute();
    const profile = route.kind === "node-proxy" ? params.requestedProfile : trackedProfile(route);
    return [browserSessionTabRouteKey(route), profile ?? ""];
  };
  const currentTabKey = () =>
    sessionKey ? JSON.stringify([sessionKey, ...routeProfileKey()]) : undefined;
  const setCurrent = (targetId: string | undefined) => {
    const key = currentTabKey();
    if (key && targetId) {
      rememberSessionCurrentTab(key, targetId);
    }
  };
  return {
    /** The tab this session last used on the current route and profile. */
    current: (): string | undefined => {
      const key = currentTabKey();
      return key ? sessionCurrentTabs().get(key) : undefined;
    },
    touch: async (targetId: string | undefined): Promise<void> => {
      if (targetId) {
        setCurrent(targetId);
        await params.registry.touchSessionBrowserTab(identity(targetId));
      }
    },
    /** A stop or start ends every tab on the profile: drop all sessions' picks there. */
    forgetProfile: (): void => {
      // Keys are JSON [sessionKey, route, profile]; match the route and profile tail.
      const tail = `,${JSON.stringify(routeProfileKey()).slice(1)}`;
      const tabs = sessionCurrentTabs();
      for (const key of tabs.keys()) {
        if (key.endsWith(tail)) {
          tabs.delete(key);
        }
      }
    },
    /** Drops the remembered tab without touching its ownership record. */
    forget: (targetId: string): void => {
      const key = currentTabKey();
      if (key && sessionCurrentTabs().get(key) === targetId) {
        sessionCurrentTabs().delete(key);
      }
    },
    untrack: async (targetId: string | undefined): Promise<void> => {
      if (targetId) {
        const key = currentTabKey();
        if (key && sessionCurrentTabs().get(key) === targetId) {
          sessionCurrentTabs().delete(key);
        }
        await params.registry.untrackSessionBrowserTab(identity(targetId));
      }
    },
    trackOpened: async (
      result: unknown,
      closeTab: (targetId: string, openedProfile?: string) => Promise<void>,
    ): Promise<void> => {
      const route = trackedRoute();
      const fallbackProfile = trackedProfile(route);
      const opened = readOpenedTab(result);
      const profile = opened.profile ?? fallbackProfile;
      try {
        await params.registry.trackSessionBrowserTab({
          sessionKey,
          targetId: opened.targetId,
          route,
          profile,
          ...(fallbackProfile && opened.profile && opened.profile !== fallbackProfile
            ? { profileAliases: [fallbackProfile] }
            : {}),
          // Sandbox/browser-bridge tabs belong to a different browser process.
          // Keep them process-local even if that server returned durable metadata.
          ownership:
            route.kind === "browser-control" && route.baseUrl ? undefined : opened.ownership,
          aliases: opened.aliases,
          ...(params.authority ? { authority: params.authority } : {}),
        });
      } catch (trackingError) {
        if (!opened.targetId) {
          throw trackingError;
        }
        try {
          await closeTab(opened.targetId, profile);
        } catch (closeError) {
          throw Object.assign(
            new Error("Failed to register browser tab cleanup and close the newly opened tab", {
              cause: closeError,
            }),
            {
              name: "BrowserTabTrackingCompensationError",
              errors: [trackingError, closeError],
            },
          );
        }
        throw trackingError;
      }
      setCurrent(opened.targetId);
    },
  };
}
