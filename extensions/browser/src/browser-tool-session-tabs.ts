import {
  asNullableRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type { BrowserSessionTabAuthority } from "./browser-runtime-state.js";
import type { BrowserTabOwnership } from "./browser/client.types.js";
import { resolveBrowserSessionKey } from "./browser/session-tab-identity.js";
import type * as sessionTabRegistry from "./browser/session-tab-registry.js";
import type { BrowserSessionTabRoute } from "./browser/session-tab-route.js";

type SessionTabRegistry = Pick<
  typeof sessionTabRegistry,
  | "trackSessionBrowserTab"
  | "touchSessionBrowserTab"
  | "untrackSessionBrowserTab"
  | "latestSessionBrowserTab"
  | "selectedSessionBrowserTab"
  | "selectSessionBrowserTab"
  | "clearSessionBrowserTabSelection"
  | "adoptSessionBrowserTabReplacement"
>;

function readOpenedTab(result: unknown) {
  const opened = asNullableRecord(result);
  if (!opened) {
    return { aliases: [] };
  }
  const targetId = normalizeOptionalString(opened.targetId);
  const stableTabId = normalizeOptionalString(opened.tabId);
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
  const ownership = rawOwnership?.status === "durable" && !profile ? undefined : rawOwnership;
  return { targetId, stableTabId, aliases: [...new Set(aliases)], profile, ownership };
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
  durableTargetIdIsActionId?: boolean;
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
  const isBridgeWithoutProfile = (route: BrowserSessionTabRoute) =>
    route.kind === "browser-control" && Boolean(route.baseUrl) && !params.requestedProfile;
  const trackedProfile = (route: BrowserSessionTabRoute) =>
    route.kind === "node-proxy"
      ? (params.routeProfile?.() ?? params.requestedProfile)
      : isBridgeWithoutProfile(route)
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
  const owner = () => {
    const route = trackedRoute();
    return { sessionKey, route, profile: trackedProfile(route) };
  };
  return {
    latest: async () => {
      if (!sessionKey) {
        return undefined;
      }
      const route = trackedRoute();
      const profile = trackedProfile(route);
      if (route.kind === "node-proxy") {
        return undefined;
      }
      return await params.registry.latestSessionBrowserTab({
        sessionKey,
        route,
        profile,
        includeDurable: params.durableTargetIdIsActionId === true,
        ...(params.authority ? { authority: params.authority } : {}),
      });
    },
    selected: (): string | undefined =>
      sessionKey ? params.registry.selectedSessionBrowserTab(owner()) : undefined,
    select: (targetId: string): void => {
      if (sessionKey) {
        params.registry.selectSessionBrowserTab({ ...owner(), targetId });
      }
    },
    deselect: (): void => {
      if (sessionKey) {
        params.registry.clearSessionBrowserTabSelection(owner());
      }
    },
    adoptReplacement: (targetId: string, replacementTargetId: string): void => {
      if (sessionKey) {
        params.registry.adoptSessionBrowserTabReplacement({
          ...owner(),
          targetId,
          replacementTargetId,
        });
      }
    },
    touch: async (targetId: string | undefined): Promise<void> => {
      if (targetId) {
        await params.registry.touchSessionBrowserTab(identity(targetId));
      }
    },
    untrack: async (targetId: string | undefined): Promise<void> => {
      if (targetId) {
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
      const openedProfile = opened.profile ?? fallbackProfile;
      const profile = isBridgeWithoutProfile(route) ? undefined : openedProfile;
      try {
        await params.registry.trackSessionBrowserTab({
          sessionKey,
          targetId: opened.targetId,
          route,
          profile,
          ...(fallbackProfile && opened.profile && opened.profile !== fallbackProfile
            ? { profileAliases: [fallbackProfile] }
            : {}),
          ownership:
            route.kind === "browser-control" && route.baseUrl ? undefined : opened.ownership,
          aliases: opened.aliases,
          stableTabId: opened.stableTabId,
          ...(params.authority ? { authority: params.authority } : {}),
        });
      } catch (trackingError) {
        if (!opened.targetId) {
          throw trackingError;
        }
        try {
          await closeTab(opened.targetId, openedProfile);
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
    },
  };
}
