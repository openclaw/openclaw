import { resolveGlobalMap } from "openclaw/plugin-sdk/global-singleton";
import { normalizeTrimmedStringList } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  getOptionalBrowserStateRuntime,
  type BrowserStateRuntime,
} from "../browser-runtime-state.js";
import { getBrowserControlOwner, getBrowserProfileOwner } from "./control-owner.js";
import { browserSessionTabRouteKey, type BrowserSessionTabRoute } from "./session-tab-route.js";

type AliasIdentity = {
  sessionKey: string;
  targetId: string;
  route?: BrowserSessionTabRoute;
  profile?: string;
};

function interactionKey(identity: AliasIdentity): string {
  const route = browserSessionTabRouteKey(identity.route ?? { kind: "browser-control" });
  return `${identity.sessionKey}\u0000${route}\u0000${identity.profile ?? ""}\u0000${identity.targetId}`;
}

function normalizedAliases<T extends string | undefined>(
  primary: T,
  aliases: Array<string | undefined>,
): Set<T | string> {
  return new Set([primary, ...normalizeTrimmedStringList(aliases)]);
}

function createTabAliasIndex<T>(
  aliasSymbol: string,
  exactSymbol: string,
  keyOf: (target: T) => string,
) {
  const mappings = (kind: "alias" | "exact") =>
    resolveGlobalMap<string, Map<string, T>>(
      Symbol.for(kind === "exact" ? exactSymbol : aliasSymbol),
    );
  const clear = (targetKey: string) => {
    for (const kind of ["alias", "exact"] as const) {
      const index = mappings(kind);
      for (const [key, targets] of index) {
        targets.delete(targetKey);
        if (targets.size === 0) {
          index.delete(key);
        }
      }
    }
  };
  const addEntry = (kind: "alias" | "exact", aliasIdentity: AliasIdentity, target: T) => {
    const index = mappings(kind);
    const key = interactionKey(aliasIdentity);
    const targets = index.get(key) ?? new Map<string, T>();
    targets.set(keyOf(target), target);
    index.set(key, targets);
  };
  return {
    clear,
    link: (identity: AliasIdentity, alias: string, target: T) => {
      addEntry("alias", { ...identity, targetId: alias }, target);
    },
    reset: () => {
      mappings("alias").clear();
      mappings("exact").clear();
    },
    forget: (identity: AliasIdentity) => {
      mappings("alias").delete(interactionKey(identity));
      mappings("exact").delete(interactionKey(identity));
    },
    remember: (
      identity: AliasIdentity,
      aliases: Array<string | undefined>,
      target: T,
      profileAliases: Array<string | undefined> = [],
    ) => {
      clear(keyOf(target));
      for (const profile of normalizedAliases(identity.profile, profileAliases)) {
        addEntry("exact", { ...identity, profile }, target);
        for (const targetId of normalizedAliases(identity.targetId, aliases)) {
          addEntry("alias", { ...identity, profile, targetId }, target);
        }
      }
    },
    read: (identity: AliasIdentity, kind: "alias" | "exact" = "alias") => {
      const targets = mappings(kind).get(interactionKey(identity));
      return {
        target: targets?.size === 1 ? targets.values().next().value : undefined,
        hasCandidates: (targets?.size ?? 0) > 0,
      };
    },
  };
}

const durableAliases = createTabAliasIndex(
  "openclaw.browser.session-tabs.interaction-storage-keys",
  "openclaw.browser.session-tabs.exact-interaction-storage-keys",
  (storageKey: string) => storageKey,
);

type StableTabIdRecord = {
  tabId: string;
  runtime: BrowserStateRuntime | null;
  controlOwner: object | null;
  profileOwner: object | null;
};

const stableTabIds = () =>
  resolveGlobalMap<string, StableTabIdRecord>(
    Symbol.for("openclaw.browser.session-tabs.stable-tab-ids"),
  );

function isHostRoute(route: BrowserSessionTabRoute): boolean {
  return route.kind === "browser-control" && !route.baseUrl;
}

function stableTabIdOwners(route: BrowserSessionTabRoute, profile: string | undefined) {
  return isHostRoute(route)
    ? {
        runtime: getOptionalBrowserStateRuntime(),
        controlOwner: getBrowserControlOwner(),
        profileOwner: getBrowserProfileOwner(profile),
      }
    : { runtime: null, controlOwner: null, profileOwner: null };
}

export function rememberStableTabId(
  targetKey: string,
  tabId: string | undefined,
  route: BrowserSessionTabRoute,
  profile: string | undefined,
): void {
  if (tabId) {
    stableTabIds().set(targetKey, { tabId, ...stableTabIdOwners(route, profile) });
  } else {
    stableTabIds().delete(targetKey);
  }
}

export function readStableTabId(
  targetKey: string,
  route: BrowserSessionTabRoute,
  profile: string | undefined,
): string | undefined {
  const record = stableTabIds().get(targetKey);
  if (!record) {
    return undefined;
  }
  const owners = stableTabIdOwners(route, profile);
  return record.runtime === owners.runtime &&
    record.controlOwner === owners.controlOwner &&
    record.profileOwner === owners.profileOwner
    ? record.tabId
    : undefined;
}

export function clearDurableTabAliases(storageKey: string): void {
  durableAliases.clear(storageKey);
  stableTabIds().delete(storageKey);
}

export const resetDurableTabAliases = durableAliases.reset;
export const rememberDurableTabAliases = durableAliases.remember;
export const linkDurableTabAlias = durableAliases.link;
export const readDurableTabAlias = durableAliases.read;

export function volatileAliasTargetKey(target: { sessionKey: string; tabKey: string }): string {
  return JSON.stringify([target.sessionKey, target.tabKey]);
}

const volatileAliases = createTabAliasIndex(
  "openclaw.browser.session-tabs.volatile-aliases",
  "openclaw.browser.session-tabs.exact-volatile-aliases",
  volatileAliasTargetKey,
);

export function clearVolatileTabAliases(sessionKey: string, tabKey: string): void {
  const targetKey = volatileAliasTargetKey({ sessionKey, tabKey });
  volatileAliases.clear(targetKey);
  stableTabIds().delete(targetKey);
}

export function linkVolatileTabAlias(identity: AliasIdentity, alias: string, tabKey: string): void {
  volatileAliases.link(identity, alias, { sessionKey: identity.sessionKey, tabKey });
}

type SelectionOwner = Omit<AliasIdentity, "targetId">;

const sessionSelections = () =>
  resolveGlobalMap<string, string>(Symbol.for("openclaw.browser.session-tabs.selections"));

const selectionKey = (owner: SelectionOwner) => interactionKey({ ...owner, targetId: "" });

export function rememberSessionSelection(owner: SelectionOwner, targetId: string): void {
  sessionSelections().set(selectionKey(owner), targetId);
}

export function readSessionSelection(owner: SelectionOwner): string | undefined {
  return sessionSelections().get(selectionKey(owner));
}

export function forgetSessionSelection(owner: SelectionOwner): void {
  sessionSelections().delete(selectionKey(owner));
}

export function rememberVolatileTabAliases(
  identity: AliasIdentity,
  aliases: Array<string | undefined>,
  tabKey: string,
  profileAliases: Array<string | undefined> = [],
): void {
  volatileAliases.remember(
    identity,
    aliases,
    { sessionKey: identity.sessionKey, tabKey },
    profileAliases,
  );
}

export const readVolatileTabAlias = volatileAliases.read;
export const forgetVolatileTabAlias = volatileAliases.forget;
