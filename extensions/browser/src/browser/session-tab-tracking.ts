import {
  normalizeOptionalLowercaseString,
  normalizeTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  assertBrowserSessionTabAuthority,
  captureBrowserSessionTabAuthority,
  getOptionalBrowserStateRuntime,
  type BrowserDashboardRegistration,
  type BrowserSessionTabAuthority,
} from "../browser-runtime-state.js";
import type { BrowserTabOwnership } from "./client.types.js";
import {
  clearDurableTabAliases,
  forgetVolatileTabAlias,
  readDurableTabAlias,
  readVolatileTabAlias,
  rememberDurableTabAliases,
  rememberVolatileTabAliases,
} from "./session-tab-ephemeral-aliases.js";
import {
  browserSessionTabNativeIdentity,
  browserSessionTabStorageKey,
  resolveBrowserSessionKey,
} from "./session-tab-identity.js";
import {
  activeDurableStorageKeys,
  deleteVolatileSessionTab,
  forgetColdNativeActivity,
  readColdNativeActivity,
  rememberColdNativeActivity,
  type SessionTabInteractionIdentity as InteractionIdentity,
  type VolatileSessionTab as VolatileTab,
  volatileSessionTabTargetKey,
  sessionTabSelectionKey,
  sessionTabAliases,
  sessionTabAliasKey,
  sessionTabSelections,
  volatileTabsBySession,
} from "./session-tab-process-state.js";
import { browserSessionTabRouteKey, type BrowserSessionTabRoute } from "./session-tab-route.js";
import {
  compareBrowserSessionTabProfileAliases,
  deleteBrowserSessionTabIf,
  ensureBrowserSessionTabStoreReady,
  getOptionalBrowserSessionTabStore,
  parseBrowserSessionTabRecord,
  parseBrowserDashboardStopIntent,
  sameBrowserSessionTabRecord,
  updateBrowserSessionTab,
  withoutBrowserSessionTabCleanup,
  withBrowserSessionTabSelection,
  withBrowserSessionTabOperation,
  withBrowserSessionTabNativeActivity,
  type BrowserSessionTabRecord,
  type BrowserSessionTabSelection,
} from "./session-tab-store.js";

type SessionTabParams = {
  sessionKey?: string;
  targetId?: string;
  nativeTargetId?: string;
  route?: BrowserSessionTabRoute;
  profile?: string;
  profileAliases?: Array<string | undefined>;
  ownership?: BrowserTabOwnership;
  aliases?: Array<string | undefined>;
  dashboard?: BrowserSessionTabRecord["dashboard"];
  authority?: BrowserSessionTabAuthority;
};

export type DurableTab = BrowserSessionTabRecord & {
  kind: "durable";
  storageKey: string;
};

type DurableOwnership = Extract<BrowserTabOwnership, { status: "durable" }>;

function captureSessionTabParams<T extends SessionTabParams>(input: T) {
  return {
    ...input,
    authority: captureBrowserSessionTabAuthority(input.authority),
  };
}

function normalizeProfileAliases(values?: Array<string | undefined>): string[] {
  return [
    ...new Set(
      (values ?? [])
        .map(normalizeOptionalLowercaseString)
        .filter((value): value is string => Boolean(value)),
    ),
  ].toSorted(compareBrowserSessionTabProfileAliases);
}

function resolveInteractionIdentity(params: SessionTabParams): InteractionIdentity | undefined {
  const sessionKey = resolveBrowserSessionKey(params.sessionKey);
  const targetId = params.targetId?.trim();
  if (!sessionKey || !targetId) {
    return undefined;
  }
  const profile = normalizeOptionalLowercaseString(params.profile);
  return {
    sessionKey,
    targetId,
    route: params.route ?? { kind: "browser-control" },
    ...(profile ? { profile } : {}),
  };
}

function isVolatileRoute(route: BrowserSessionTabRoute): boolean {
  return route.kind === "node-proxy" || Boolean(route.baseUrl);
}

function durableOwnership(params: SessionTabParams): DurableOwnership | undefined {
  return params.ownership?.status === "durable" ? params.ownership : undefined;
}

async function deleteInvalidRecord(
  key: string,
  authority: BrowserSessionTabAuthority,
  onWarn?: (message: string) => void,
): Promise<void> {
  try {
    await deleteBrowserSessionTabIf(
      key,
      (current) => {
        if (parseBrowserDashboardStopIntent(key, current)) {
          return false;
        }
        const record = parseBrowserSessionTabRecord(current);
        return !record || browserSessionTabStorageKey(record) !== key;
      },
      authority,
    );
  } catch (error) {
    onWarn?.(`failed to delete invalid browser session tab record: ${String(error)}`);
    return;
  }
  onWarn?.("deleted invalid browser session tab record");
}

export async function readDurableTabs(
  onWarn?: (message: string) => void,
  suppliedAuthority: BrowserSessionTabAuthority = {},
  options: { readOnly?: boolean } = {},
): Promise<DurableTab[]> {
  const authority = captureBrowserSessionTabAuthority(suppliedAuthority);
  const store = getOptionalBrowserSessionTabStore(authority);
  if (!store) {
    if (options.readOnly) {
      authority.assertCurrent?.();
    }
    return [];
  }
  await ensureBrowserSessionTabStoreReady(authority.runtime);
  if (options.readOnly) {
    assertBrowserSessionTabAuthority(authority);
  }
  const entries = await store.entries();
  if (options.readOnly) {
    assertBrowserSessionTabAuthority(authority);
  }
  const tabs: DurableTab[] = [];
  for (const entry of entries) {
    if (!options.readOnly && parseBrowserDashboardStopIntent(entry.key, entry.value)) {
      continue;
    }
    const record = parseBrowserSessionTabRecord(entry.value);
    if (!record || browserSessionTabStorageKey(record) !== entry.key) {
      if (!options.readOnly) {
        await deleteInvalidRecord(entry.key, authority, onWarn);
      }
      continue;
    }
    tabs.push({ ...record, kind: "durable", storageKey: entry.key });
  }
  return tabs;
}

export function sessionBrowserTabAliases(
  params: Pick<SessionTabParams, "sessionKey" | "route" | "profile"> & { targetId: string },
): string[] {
  const sessionKey = resolveBrowserSessionKey(params.sessionKey);
  if (!sessionKey) {
    return [];
  }
  return (
    sessionTabAliases().get(
      sessionTabAliasKey({
        sessionKey,
        targetId: params.targetId,
        route: params.route ?? { kind: "browser-control" },
        profile: normalizeOptionalLowercaseString(params.profile),
      }),
    ) ?? []
  );
}

export async function latestSessionBrowserTabTargetId(
  params: Pick<SessionTabParams, "sessionKey" | "route" | "profile" | "authority"> & {
    includeDurable?: boolean;
  },
): Promise<string | undefined> {
  const sessionKey = resolveBrowserSessionKey(params.sessionKey);
  if (!sessionKey) {
    return undefined;
  }
  const route = params.route ?? { kind: "browser-control" };
  const profile = normalizeOptionalLowercaseString(params.profile);
  const candidates: Array<{ targetId: string; lastUsedAt: number }> = [];
  const selected = sessionTabSelections().get(
    sessionTabSelectionKey({ sessionKey, route, profile }),
  );
  if (selected) {
    candidates.push(selected);
  }
  for (const tab of volatileTabsBySession().get(sessionKey)?.values() ?? []) {
    if (
      browserSessionTabRouteKey(tab.route) === browserSessionTabRouteKey(route) &&
      tab.profile === profile
    ) {
      candidates.push(tab);
    }
  }
  if (params.includeDurable && !isVolatileRoute(route) && profile) {
    for (const record of await readDurableTabs(undefined, params.authority, { readOnly: true })) {
      if (
        record.sessionKey === sessionKey &&
        (record.profile === profile || record.profileAliases?.includes(profile))
      ) {
        const coldActivity = readColdNativeActivity(browserSessionTabNativeIdentity(record));
        candidates.push({
          targetId: record.nativeTargetId,
          lastUsedAt: Math.max(record.lastUsedAt, coldActivity ?? 0),
        });
      }
    }
  }
  return candidates.toSorted((left, right) => right.lastUsedAt - left.lastUsedAt)[0]?.targetId;
}

export function resolveVolatile(
  identity: InteractionIdentity,
  options?: { readOnly?: boolean },
):
  | {
      tab: VolatileTab;
      tabKey: string;
      isExact: boolean;
    }
  | undefined {
  const state = volatileTabsBySession();
  const tabs = state.get(identity.sessionKey);
  const exactKey = volatileSessionTabTargetKey(identity);
  const exact = tabs?.get(exactKey);
  if (exact) {
    return { tab: exact, tabKey: exactKey, isExact: true };
  }
  const exactMatch = readVolatileTabAlias(identity, "exact");
  if (!exactMatch.target && exactMatch.hasCandidates) {
    return undefined;
  }
  const matched = exactMatch.target ? exactMatch : readVolatileTabAlias(identity);
  const target = matched.target;
  if (!target) {
    if (!options?.readOnly && !matched.hasCandidates) {
      forgetVolatileTabAlias(identity);
    }
    return undefined;
  }
  const tab = target.sessionKey === identity.sessionKey ? tabs?.get(target.tabKey) : undefined;
  if (!tab) {
    if (!options?.readOnly) {
      forgetVolatileTabAlias(identity);
    }
    return undefined;
  }
  return { tab, tabKey: target.tabKey, isExact: Boolean(exactMatch.target) };
}

export async function filterTrackedSessionBrowserTabs<
  T extends { targetId: string; tabId?: string },
>(
  params: Pick<SessionTabParams, "route" | "profile" | "authority"> & {
    sessionKey: string;
    tabs: readonly T[];
  },
): Promise<T[]> {
  const sessionKey = resolveBrowserSessionKey(params.sessionKey);
  if (!sessionKey || params.tabs.length === 0) {
    return [];
  }
  const route = params.route ?? { kind: "browser-control" };
  const profile = normalizeOptionalLowercaseString(params.profile);
  const durableKeys = new Set<string>();
  const nativeIdentities = new Set<string>();
  if (!isVolatileRoute(route) && profile) {
    for (const record of await readDurableTabs(undefined, params.authority, { readOnly: true })) {
      if (
        record.sessionKey !== sessionKey ||
        (record.profile !== profile && !record.profileAliases?.includes(profile))
      ) {
        continue;
      }
      durableKeys.add(record.storageKey);
      nativeIdentities.add(browserSessionTabNativeIdentity({ ...record, profile }));
    }
  }
  return params.tabs.filter((tab) =>
    [tab.targetId, tab.tabId].some((targetId) => {
      const identity = resolveInteractionIdentity({ sessionKey, route, profile, targetId });
      if (!identity) {
        return false;
      }
      if (resolveVolatile(identity, { readOnly: true })) {
        return true;
      }
      const storageKey =
        readDurableTabAlias(identity, "exact").target ?? readDurableTabAlias(identity).target;
      return (
        (storageKey !== undefined && durableKeys.has(storageKey)) ||
        (profile !== undefined &&
          nativeIdentities.has(
            browserSessionTabNativeIdentity({
              sessionKey,
              profile,
              nativeTargetId: identity.targetId,
            }),
          ))
      );
    }),
  );
}

function upsertVolatile(
  identity: InteractionIdentity,
  aliases: Array<string | undefined>,
  profileAliases: Array<string | undefined>,
  ownership: BrowserTabOwnership | undefined,
  now: number,
): void {
  const state = volatileTabsBySession();
  const tabs = state.get(identity.sessionKey) ?? new Map<string, VolatileTab>();
  const key = volatileSessionTabTargetKey(identity);
  const existing = tabs.get(key);
  tabs.set(key, {
    ...identity,
    kind: "volatile",
    registration: {},
    ...(ownership ? { ownership } : {}),
    trackedAt: existing?.trackedAt ?? now,
    lastUsedAt: now,
  });
  state.set(identity.sessionKey, tabs);
  rememberVolatileTabAliases(identity, aliases, key, profileAliases);
  sessionTabAliases().set(sessionTabAliasKey(identity), normalizeTrimmedStringList(aliases));
}

async function clearDurableForVolatile(
  identity: InteractionIdentity,
  authority: BrowserSessionTabAuthority,
  onCleared: () => void,
): Promise<boolean> {
  const mappedKey = readDurableTabAlias(identity, "exact").target;
  if (!mappedKey) {
    if (authority.runtime) {
      assertBrowserSessionTabAuthority(authority);
    }
    onCleared();
    return true;
  }
  return await withBrowserSessionTabSelection(mappedKey, authority, async (tab) => {
    const record = parseBrowserSessionTabRecord(await tab.lookup());
    assertBrowserSessionTabAuthority(authority);
    if (record) {
      if (
        !(await tab.deleteIf((current) => {
          const selected = parseBrowserSessionTabRecord(current);
          return Boolean(selected && sameBrowserSessionTabRecord(selected, record));
        }))
      ) {
        return false;
      }
    } else {
      clearDurableTabAliases(mappedKey);
      activeDurableStorageKeys().delete(mappedKey);
    }
    assertBrowserSessionTabAuthority(authority);
    onCleared();
    return true;
  });
}

export function withBrowserDashboardRegistration<T, Authority extends BrowserSessionTabAuthority>(
  targetId: string,
  profile: string | undefined,
  authority: Authority,
  register: (current: Authority) => Promise<T>,
): Promise<T> {
  if (authority.dashboardRegistration) {
    return register(authority);
  }
  const registration: BrowserDashboardRegistration = {
    kind: "dashboard-registration",
    targetId,
    profile,
  };
  const current = {
    ...authority,
    dashboardRegistration: registration,
    assertCurrent: () => {
      authority.assertCurrent?.();
      if (registration.closeDispatched) {
        throw new Error("Browser dashboard close was dispatched during registration");
      }
    },
  };
  return withBrowserSessionTabOperation(registration, current, () => register(current));
}

export async function trackSessionBrowserTab(
  input: SessionTabParams & { now?: number },
): Promise<DurableTab | undefined> {
  const params = captureSessionTabParams(input);
  const identity = resolveInteractionIdentity(params);
  if (!identity) {
    return undefined;
  }
  const ownership = durableOwnership(params);
  const profileAliases = normalizeProfileAliases(params.profileAliases);
  const now = params.now ?? Date.now();
  if (isVolatileRoute(identity.route)) {
    upsertVolatile(identity, params.aliases ?? [], profileAliases, params.ownership, now);
    return undefined;
  }
  const register = async (
    authority: BrowserSessionTabAuthority,
  ): Promise<DurableTab | undefined> => {
    await ensureBrowserSessionTabStoreReady(authority.runtime);
    if (!ownership) {
      if (
        !(await clearDurableForVolatile(identity, authority, () => {
          upsertVolatile(identity, params.aliases ?? [], profileAliases, params.ownership, now);
        }))
      ) {
        throw new Error("durable browser tab changed during non-durable transition");
      }
      return undefined;
    }
    if (!identity.profile) {
      throw new Error("durable browser tab tracking requires an explicit profile");
    }
    const profile = identity.profile;
    const storageKey = browserSessionTabStorageKey({
      ...ownership,
      sessionKey: identity.sessionKey,
    });
    const registered = await updateBrowserSessionTab(
      storageKey,
      (current) => {
        const existing = parseBrowserSessionTabRecord(current);
        const persistedProfileAliases = normalizeProfileAliases([
          ...(existing?.profileAliases ?? []),
          existing?.profile,
          ...profileAliases,
        ]).filter((alias) => alias !== profile);
        return {
          version: 1,
          sessionKey: identity.sessionKey,
          nativeTargetId: ownership.nativeTargetId,
          profile,
          ...(persistedProfileAliases.length > 0
            ? { profileAliases: persistedProfileAliases }
            : {}),
          profileFingerprint: ownership.profileFingerprint,
          browserInstanceFingerprint: ownership.browserInstanceFingerprint,
          interactionTargetKind:
            identity.targetId === ownership.nativeTargetId ? "native" : "opaque",
          trackedAt: existing?.trackedAt ?? now,
          lastUsedAt: now,
          ...(params.dashboard
            ? { dashboard: params.dashboard }
            : existing?.dashboard
              ? { dashboard: existing.dashboard }
              : {}),
        };
      },
      {
        ...authority,
        onCommitted: (record) => {
          rememberDurableTabAliases(
            identity,
            params.aliases ?? [],
            storageKey,
            record.profileAliases,
          );
          sessionTabAliases().set(
            sessionTabAliasKey(identity),
            normalizeTrimmedStringList(params.aliases ?? []),
          );
          activeDurableStorageKeys().add(storageKey);
          deleteVolatileSessionTab(identity.sessionKey, volatileSessionTabTargetKey(identity));
        },
      },
    );
    return registered ? { ...registered, kind: "durable", storageKey } : undefined;
  };
  return params.dashboard && ownership
    ? await withBrowserDashboardRegistration(
        ownership.nativeTargetId,
        identity.profile,
        params.authority,
        register,
      )
    : await register(params.authority);
}

function canonicalStorageKey(
  params: SessionTabParams,
  identity: InteractionIdentity,
): string | undefined {
  const ownership = durableOwnership(params);
  if (ownership && !identity.profile) {
    return undefined;
  }
  return ownership
    ? browserSessionTabStorageKey({ ...ownership, sessionKey: identity.sessionKey })
    : readDurableTabAlias(identity).target;
}

export async function touchSessionBrowserTab(
  input: SessionTabParams & { now?: number },
): Promise<void> {
  const params = captureSessionTabParams(input);
  const identity = resolveInteractionIdentity(params);
  if (!identity) {
    return;
  }
  const now = params.now ?? Date.now();
  sessionTabSelections().set(sessionTabSelectionKey(identity), {
    targetId: identity.targetId,
    lastUsedAt: now,
  });
  const volatile = resolveVolatile(identity);
  if (volatile) {
    volatileTabsBySession()
      .get(identity.sessionKey)
      ?.set(volatile.tabKey, { ...volatile.tab, lastUsedAt: now });
  }
  if (isVolatileRoute(identity.route) || !getOptionalBrowserSessionTabStore()) {
    return;
  }
  await ensureBrowserSessionTabStoreReady(params.authority.runtime);
  const key = canonicalStorageKey(params, identity);
  if (
    key &&
    (await updateBrowserSessionTab(
      key,
      (current) => {
        const record = parseBrowserSessionTabRecord(current);
        if (!record) {
          return undefined;
        }
        return {
          ...(record.cleanupKind === "sweep" ? withoutBrowserSessionTabCleanup(record) : record),
          lastUsedAt: now,
        };
      },
      { ...params.authority, onCommitted: () => activeDurableStorageKeys().add(key) },
    ))
  ) {
    return;
  }
  if (identity.profile) {
    const nativeTargetId = params.nativeTargetId?.trim() || identity.targetId;
    const coldIdentity = browserSessionTabNativeIdentity({
      sessionKey: identity.sessionKey,
      profile: identity.profile,
      nativeTargetId,
    });
    await withBrowserSessionTabNativeActivity(coldIdentity, params.authority, async (store) => {
      if (
        readColdNativeActivity(coldIdentity) !== undefined ||
        (await store.entries()).some(({ key: entryKey, value }) => {
          const tab = parseBrowserSessionTabRecord(value);
          return (
            tab?.interactionTargetKind === "native" &&
            browserSessionTabNativeIdentity(tab) === coldIdentity &&
            browserSessionTabStorageKey(tab) === entryKey
          );
        })
      ) {
        if (getOptionalBrowserStateRuntime() === params.authority.runtime) {
          rememberColdNativeActivity(coldIdentity, now);
        }
      }
    });
  }
}

export async function untrackSessionBrowserTab(input: SessionTabParams): Promise<void> {
  const params = captureSessionTabParams(input);
  const identity = resolveInteractionIdentity(params);
  if (!identity) {
    return;
  }
  const selectionKey = sessionTabSelectionKey(identity);
  if (sessionTabSelections().get(selectionKey)?.targetId === identity.targetId) {
    sessionTabSelections().delete(selectionKey);
  }
  const initialVolatile = resolveVolatile(identity);
  if (isVolatileRoute(identity.route) || !getOptionalBrowserSessionTabStore()) {
    if (initialVolatile) {
      deleteVolatileSessionTab(identity.sessionKey, initialVolatile.tabKey);
    }
    return;
  }
  await ensureBrowserSessionTabStoreReady(params.authority.runtime);
  const key = canonicalStorageKey(params, identity);
  const untrack = async (tab?: BrowserSessionTabSelection) => {
    const record = tab ? parseBrowserSessionTabRecord(await tab.lookup()) : undefined;
    assertBrowserSessionTabAuthority(params.authority);
    const volatile = resolveVolatile(identity);
    const deleteSelected = async () => {
      if (tab && record) {
        await tab.deleteIf((current) => {
          const selected = parseBrowserSessionTabRecord(current);
          return Boolean(selected && sameBrowserSessionTabRecord(selected, record));
        });
      }
    };
    if (record && durableOwnership(params)) {
      await deleteSelected();
      return;
    }
    const volatileExact = readVolatileTabAlias(identity, "exact");
    const durableExact = readDurableTabAlias(identity, "exact");
    if (volatile?.isExact && !durableExact.hasCandidates) {
      deleteVolatileSessionTab(identity.sessionKey, volatile.tabKey);
      return;
    }
    if (record && durableExact.target === key && !volatileExact.hasCandidates) {
      await deleteSelected();
      return;
    }
    const volatileCandidate = Boolean(volatile) || readVolatileTabAlias(identity).hasCandidates;
    const durableCandidate = Boolean(record) || readDurableTabAlias(identity).hasCandidates;
    if (volatileCandidate && durableCandidate) {
      return;
    }
    if (volatile) {
      deleteVolatileSessionTab(identity.sessionKey, volatile.tabKey);
    } else if (record) {
      await deleteSelected();
    } else if (!volatileCandidate && !durableCandidate && identity.profile) {
      const identityKey = browserSessionTabNativeIdentity({
        sessionKey: identity.sessionKey,
        profile: identity.profile,
        nativeTargetId: params.nativeTargetId?.trim() || identity.targetId,
      });
      await withBrowserSessionTabNativeActivity(identityKey, params.authority, async () => {
        forgetColdNativeActivity(identityKey);
      });
    }
  };
  if (key) {
    await withBrowserSessionTabSelection(key, params.authority, untrack);
  } else {
    await untrack();
  }
}
