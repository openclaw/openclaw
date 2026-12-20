import { resolveGlobalMap, resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import type { BrowserTabOwnership } from "./client.types.js";
import { clearVolatileTabAliases } from "./session-tab-ephemeral-aliases.js";
import { browserSessionTabRouteKey, type BrowserSessionTabRoute } from "./session-tab-route.js";

export type SessionTabInteractionIdentity = {
  sessionKey: string;
  targetId: string;
  route: BrowserSessionTabRoute;
  profile?: string;
};

export type VolatileSessionTab = SessionTabInteractionIdentity & {
  kind: "volatile";
  registration: object;
  ownership?: BrowserTabOwnership;
  aliases?: string[];
  trackedAt: number;
  lastUsedAt: number;
};

export function volatileSessionTabTargetKey(
  identity: Pick<SessionTabInteractionIdentity, "targetId" | "route" | "profile">,
): string {
  return `${identity.targetId}\u0000${browserSessionTabRouteKey(identity.route)}\u0000${identity.profile ?? ""}`;
}

export function sameVolatileSessionTab(
  left: VolatileSessionTab,
  right: VolatileSessionTab,
): boolean {
  return (
    volatileSessionTabTargetKey(left) === volatileSessionTabTargetKey(right) &&
    left.sessionKey === right.sessionKey &&
    left.trackedAt === right.trackedAt &&
    left.lastUsedAt === right.lastUsedAt
  );
}

const volatileStateSymbol = Symbol.for("openclaw.browser.session-tabs.volatile");
const sessionSelectionStateSymbol = Symbol.for("openclaw.browser.session-tabs.selection");
const volatileCleanupStateSymbol = Symbol.for("openclaw.browser.session-tabs.volatile-cleanup");
const activeDurableStateSymbol = Symbol.for("openclaw.browser.session-tabs.active-durable-keys");
const coldNativeActivityStateSymbol = Symbol.for(
  "openclaw.browser.session-tabs.cold-native-activity",
);

export function activeDurableStorageKeys(): Set<string> {
  return resolveGlobalSingleton(activeDurableStateSymbol, () => new Set<string>());
}

export type SessionTabSelection = { targetId: string; lastUsedAt: number };

export function sessionTabSelectionKey(
  identity: Pick<SessionTabInteractionIdentity, "sessionKey" | "route" | "profile">,
): string {
  return `${identity.sessionKey}\u0000${browserSessionTabRouteKey(identity.route)}\u0000${identity.profile ?? ""}`;
}

export function sessionTabSelections(): Map<string, SessionTabSelection> {
  return resolveGlobalMap(sessionSelectionStateSymbol);
}

export function volatileTabsBySession(): Map<string, Map<string, VolatileSessionTab>> {
  return resolveGlobalMap(volatileStateSymbol);
}

export type VolatileTabCleanupResult = {
  closed: number;
  cancelledByActivity: boolean;
};

export function volatileTabCleanupByTarget(): Map<string, Promise<VolatileTabCleanupResult>> {
  return resolveGlobalMap(volatileCleanupStateSymbol);
}

export function volatileRegistrationsForTarget(targetKey: string): VolatileSessionTab[] {
  const result: VolatileSessionTab[] = [];
  for (const tabs of volatileTabsBySession().values()) {
    for (const tab of tabs.values()) {
      if (volatileSessionTabTargetKey(tab) === targetKey) {
        result.push(tab);
      }
    }
  }
  return result;
}

export function deleteVolatileRegistrations(tabs: VolatileSessionTab[]): void {
  for (const tab of tabs) {
    const targetKey = volatileSessionTabTargetKey(tab);
    const current = volatileTabsBySession().get(tab.sessionKey)?.get(targetKey);
    if (current?.registration === tab.registration) {
      deleteVolatileSessionTab(tab.sessionKey, targetKey);
    }
  }
}

export function deleteVolatileSessionTab(sessionKey: string, tabKey: string): void {
  const state = volatileTabsBySession();
  const tabs = state.get(sessionKey);
  tabs?.delete(tabKey);
  clearVolatileTabAliases(sessionKey, tabKey);
  if (tabs?.size === 0) {
    state.delete(sessionKey);
  }
}

function coldNativeActivity(): Map<string, number> {
  return resolveGlobalMap(coldNativeActivityStateSymbol);
}

export function rememberColdNativeActivity(identity: string, now: number): void {
  coldNativeActivity().set(identity, now);
}

export function forgetColdNativeActivity(identity: string): void {
  coldNativeActivity().delete(identity);
}

export function readColdNativeActivity(identity: string): number | undefined {
  return coldNativeActivity().get(identity);
}
