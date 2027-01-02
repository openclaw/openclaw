import {
  browserLoginForTab,
  captureBrowserSessionTabAuthority,
  isBrowserStateRuntimeCurrent,
  type BrowserSessionTabAuthority,
} from "../browser-runtime-state.js";
import { BROWSER_TAB_UNREACHABLE_RETIRE_MS } from "./constants.js";
import { BrowserControlUnavailableError, isBrowserAttachUnavailableError } from "./errors.js";
import {
  type CleanupKind,
  type CloseParams,
  closeDurableTab,
  isIgnorableTabCloseError,
} from "./session-tab-cleanup-claim.js";
import {
  browserSessionTabNativeIdentity,
  resolveBrowserSessionKey,
} from "./session-tab-identity.js";
import {
  activeDurableStorageKeys,
  deleteVolatileRegistrations,
  readColdNativeActivity,
  sameVolatileSessionTab,
  type VolatileSessionTab as VolatileTab,
  volatileRegistrationsForTarget,
  volatileSessionTabTargetKey,
  volatileTabCleanupByTarget,
  volatileTabsBySession,
} from "./session-tab-process-state.js";
import {
  readBrowserDashboardStopIntents,
  withBrowserSessionTabOperation,
} from "./session-tab-store.js";
import { readDurableTabs, resolveVolatile, type DurableTab } from "./session-tab-tracking.js";

export {
  filterTrackedSessionBrowserTabs,
  trackSessionBrowserTab,
  touchSessionBrowserTab,
  untrackSessionBrowserTab,
} from "./session-tab-tracking.js";

type TrackedTab = VolatileTab | DurableTab;

function trackedTabIdentity(tab: TrackedTab): string {
  return tab.kind === "durable"
    ? `durable:${tab.storageKey}`
    : `volatile:${tab.sessionKey}:${volatileSessionTabTargetKey(tab)}`;
}

function reservedForLogin(tab: TrackedTab, authority?: BrowserSessionTabAuthority) {
  const localId =
    tab.kind === "durable"
      ? tab.nativeTargetId
      : tab.route.kind === "browser-control" && !tab.route.baseUrl
        ? tab.targetId
        : undefined;
  return localId && browserLoginForTab(localId, authority?.runtime);
}

function selectStaleTrackedTabs(params: {
  authority: BrowserSessionTabAuthority;
  tabs: TrackedTab[];
  now: number;
  idleMs?: number;
  maxTabsPerSession?: number;
  sessionFilter?: (sessionKey: string) => boolean;
  capSessionFilter?: (sessionKey: string) => boolean;
  capTrackedSince?: number;
  capCarriedSessions?: Set<string>;
}): TrackedTab[] {
  const selected = new Map<string, TrackedTab>();
  const activeBySession = new Map<string, TrackedTab[]>();
  const nativeIdentityCounts = new Map<string, number>();
  const observedNativeActivity = new Map<string, number>();
  const carried = params.capCarriedSessions ?? new Set<string>();
  for (const tab of params.tabs) {
    if (params.capTrackedSince !== undefined && tab.trackedAt < params.capTrackedSince) {
      carried.add(tab.sessionKey);
    }
    if (tab.kind !== "durable" || tab.interactionTargetKind !== "native") {
      continue;
    }
    const identity = browserSessionTabNativeIdentity(tab);
    nativeIdentityCounts.set(identity, (nativeIdentityCounts.get(identity) ?? 0) + 1);
    const observedAt = readColdNativeActivity(identity);
    if (observedAt !== undefined) {
      observedNativeActivity.set(tab.storageKey, observedAt);
    }
  }
  const effectiveLastUsedAt = (tab: TrackedTab): number =>
    tab.kind === "durable"
      ? Math.max(tab.lastUsedAt, observedNativeActivity.get(tab.storageKey) ?? 0)
      : tab.lastUsedAt;

  for (const tab of params.tabs) {
    if (tab.kind === "durable" && tab.dashboard) {
      continue;
    }
    const observedAt =
      tab.kind === "durable" ? observedNativeActivity.get(tab.storageKey) : undefined;
    const isActiveDurable =
      tab.kind === "durable" && activeDurableStorageKeys().has(tab.storageKey);
    const isUnambiguousNative =
      tab.kind === "durable" &&
      tab.interactionTargetKind === "native" &&
      nativeIdentityCounts.get(browserSessionTabNativeIdentity(tab)) === 1;
    const activitySupersedesSweep =
      tab.kind === "durable" &&
      tab.cleanupKind === "sweep" &&
      observedAt !== undefined &&
      observedAt >= (tab.cleanupRequestedAt ?? 0);
    const idleEligible = !params.sessionFilter || params.sessionFilter(tab.sessionKey);
    const capEligible = params.capSessionFilter
      ? params.capSessionFilter(tab.sessionKey)
      : idleEligible;
    const recountDeferred =
      tab.kind === "durable" && tab.cleanupKind !== "lifecycle" && !idleEligible && capEligible;
    if (
      tab.kind === "durable" &&
      tab.cleanupAttemptToken &&
      !activitySupersedesSweep &&
      !recountDeferred
    ) {
      if (tab.cleanupKind === "lifecycle" || isActiveDurable || isUnambiguousNative) {
        selected.set(trackedTabIdentity(tab), tab);
      }
      continue;
    }
    if (!idleEligible && !capEligible) {
      continue;
    }
    if (
      tab.kind === "durable" &&
      !isActiveDurable &&
      (tab.interactionTargetKind === "opaque" || !isUnambiguousNative)
    ) {
      continue;
    }
    const active = activeBySession.get(tab.sessionKey) ?? [];
    active.push(tab);
    activeBySession.set(tab.sessionKey, active);
  }
  for (const tabs of activeBySession.values()) {
    tabs.sort(
      (left, right) =>
        effectiveLastUsedAt(left) - effectiveLastUsedAt(right) || left.trackedAt - right.trackedAt,
    );
    const first = tabs[0];
    const sessionIdle = !first || !params.sessionFilter || params.sessionFilter(first.sessionKey);
    const sessionCap =
      !first ||
      ((params.capSessionFilter ? params.capSessionFilter(first.sessionKey) : sessionIdle) &&
        (sessionIdle || !carried.has(first.sessionKey)));
    const limit = sessionCap ? params.maxTabsPerSession : undefined;
    let remaining = tabs.length;
    for (const tab of tabs) {
      const idle =
        sessionIdle &&
        params.idleMs &&
        params.idleMs > 0 &&
        params.now - effectiveLastUsedAt(tab) >= params.idleMs;
      if (!idle && !(limit && limit > 0 && remaining > limit)) {
        break;
      }
      if (!reservedForLogin(tab, params.authority)) {
        selected.set(trackedTabIdentity(tab), tab);
        remaining--;
      }
    }
  }
  return [...selected.values()];
}

function readVolatileTabs(sessionKeys?: ReadonlySet<string>): Map<string, VolatileTab[]> {
  const current = volatileTabsBySession();
  const volatile = new Map<string, VolatileTab[]>();
  for (const sessionKey of sessionKeys ?? current.keys()) {
    if (resolveBrowserSessionKey(sessionKey) !== sessionKey) {
      continue;
    }
    const tabs = current.get(sessionKey);
    if (tabs) {
      volatile.set(sessionKey, Array.from(tabs.values()));
    }
  }
  return volatile;
}

async function performVolatileCleanup(
  candidate: VolatileTab,
  params: CloseParams & { capRecheck?: () => Promise<boolean> },
  cleanupKind: CleanupKind,
  now: number,
): Promise<number> {
  const inFlight = volatileTabCleanupByTarget();
  const targetKey = volatileSessionTabTargetKey(candidate);
  let cancelledByActivity = false;
  const resolveCurrent = () => {
    const current = resolveVolatile(candidate)?.tab;
    if (current?.registration !== candidate.registration) {
      return undefined;
    }
    if (cleanupKind === "sweep" && !sameVolatileSessionTab(current, candidate)) {
      cancelledByActivity = true;
      return undefined;
    }
    return current;
  };
  for (let existing = inFlight.get(targetKey); existing; existing = inFlight.get(targetKey)) {
    const result = await existing;
    if (cleanupKind !== "lifecycle" || !result.cancelledByActivity || !resolveCurrent()) {
      return 0;
    }
  }
  const attempt = Promise.resolve().then(async () => {
    if (params.prepareCurrent && !(await params.prepareCurrent())) {
      return 0;
    }
    if (!isCleanupCurrent(params)) {
      return 0;
    }
    params.authority?.assertCurrent?.();
    let tab = resolveCurrent();
    if (!tab) {
      return 0;
    }
    const registrations = volatileRegistrationsForTarget(targetKey);
    let closeTab = params.closeTab;
    try {
      if (!closeTab && tab.route.kind === "browser-control") {
        const { browserCloseTabByRawTargetId } = await import("./client-tab-close.runtime.js");
        const latest = resolveCurrent();
        if (!latest) {
          return 0;
        }
        tab = latest;
        closeTab = ({ baseUrl, targetId, profile }) =>
          browserCloseTabByRawTargetId(baseUrl, targetId, { profile });
      }
      if (params.capRecheck) {
        if (!(await params.capRecheck())) {
          return 0;
        }
        const latest = resolveCurrent();
        if (!latest) {
          return 0;
        }
        tab = latest;
      }
      params.authority?.assertCurrent?.();
      if (!isCleanupCurrent(params)) {
        return 0;
      }
      if (closeTab) {
        await closeTab({
          targetId: tab.targetId,
          ...(tab.route.kind === "browser-control" && tab.route.baseUrl
            ? { baseUrl: tab.route.baseUrl }
            : {}),
          ...(tab.route.kind === "node-proxy" ? { route: tab.route } : {}),
          ...(tab.profile ? { profile: tab.profile } : {}),
        });
      } else if (tab.route.kind === "node-proxy") {
        const outcome = await tab.route.closeTarget({
          targetId: tab.targetId,
          profile: tab.profile,
          ownership: tab.ownership,
        });
        if (outcome.status === "cancelled" || outcome.status === "unavailable") {
          params.onWarn?.(
            `deferred tracked browser tab ${tab.targetId}: ${outcome.status === "unavailable" ? outcome.reason : "cleanup cancelled"}`,
          );
          return 0;
        }
        if (outcome.status === "ownership-mismatch") {
          params.onWarn?.(`retired tracked browser tab ${tab.targetId}: ownership mismatch`);
        }
        deleteVolatileRegistrations(registrations);
        return outcome.status === "closed" ? 1 : 0;
      }
    } catch (error) {
      const attachUnavailable = isBrowserAttachUnavailableError(error);
      if (
        tab.route.kind === "browser-control" &&
        (attachUnavailable ||
          (tab.route.baseUrl && error instanceof BrowserControlUnavailableError))
      ) {
        const reason = attachUnavailable ? error.message : "browser control unavailable";
        const current = resolveCurrent();
        if (current && now - current.lastUsedAt >= BROWSER_TAB_UNREACHABLE_RETIRE_MS) {
          deleteVolatileRegistrations([current]);
          params.onWarn?.(`retired unreachable tracked browser tab ${tab.targetId}: ${reason}`);
        } else if (current) {
          params.onWarn?.(`deferred tracked browser tab ${tab.targetId}: ${reason}`);
        }
        return 0;
      }
      if (closeTab && tab.route.kind === "browser-control" && isIgnorableTabCloseError(error)) {
        deleteVolatileRegistrations(registrations);
        return 0;
      }
      params.onWarn?.(`failed to close tracked browser tab ${tab.targetId}: ${String(error)}`);
      return 0;
    }
    deleteVolatileRegistrations(registrations);
    return 1;
  });
  const cleanup = attempt
    .then((closed) => ({ closed, cancelledByActivity }))
    .finally(() => {
      inFlight.delete(targetKey);
    });
  inFlight.set(targetKey, cleanup);
  return (await cleanup).closed;
}

async function closeTrackedTabs(
  tabs: TrackedTab[],
  params: CloseParams & {
    cleanupKind: CleanupKind;
    now?: number;
    capRecheck?: (tab: TrackedTab) => (() => Promise<boolean>) | undefined;
  },
): Promise<number> {
  let closed = 0;
  const now = params.now ?? Date.now();
  for (const tab of tabs) {
    if (params.cleanupKind === "sweep" && reservedForLogin(tab, params.authority)) {
      continue;
    }
    const closeParams = { ...params, capRecheck: params.capRecheck?.(tab) };
    closed +=
      tab.kind === "durable"
        ? await closeDurableTab(tab, closeParams, now, params.cleanupKind)
        : await performVolatileCleanup(tab, closeParams, params.cleanupKind, now);
  }
  return closed;
}

async function withTrackedTabCleanup<T>(
  authority: BrowserSessionTabAuthority,
  cleanup: () => Promise<T>,
): Promise<T> {
  return authority.runtime
    ? await withBrowserSessionTabOperation(Symbol("cleanup"), authority, cleanup)
    : await cleanup();
}

function isCleanupCurrent(params: CloseParams): boolean {
  return isBrowserStateRuntimeCurrent(params.authority?.runtime, params.isCurrent);
}

async function prepareTrackedTabCleanup(
  params: CloseParams & { sessionKeys?: Array<string | undefined> },
) {
  let dashboardClosed = 0;
  let durable = await readDurableTabs(params.onWarn, params.authority);
  const hasDashboard =
    durable.some((tab) => tab.dashboard) ||
    (await readBrowserDashboardStopIntents(params.authority)).length;
  if (hasDashboard) {
    const { reconcileBrowserDashboards } = await import("../browser-dashboard.js");
    if (!isCleanupCurrent(params)) {
      return { dashboardClosed, durable: undefined };
    }
    dashboardClosed = await reconcileBrowserDashboards(params);
    durable = await readDurableTabs(params.onWarn, params.authority);
  }
  return { dashboardClosed, durable: isCleanupCurrent(params) ? durable : undefined };
}

export async function closeTrackedBrowserTabsForSessions(
  input: CloseParams & { sessionKeys: Array<string | undefined>; now?: number },
): Promise<number> {
  if (input.sessionEntryCurrent && typeof input.prepareCurrent !== "function") {
    input.onWarn?.("browser cleanup unavailable: sessionEntryCurrent requires prepareCurrent");
    return 0;
  }
  const params = {
    ...input,
    authority: captureBrowserSessionTabAuthority(input.authority),
  };
  const sessionKeys = new Set(
    params.sessionKeys
      .map((key) => resolveBrowserSessionKey(key))
      .filter((key) => key !== undefined),
  );
  if (sessionKeys.size === 0) {
    return 0;
  }
  const volatile = readVolatileTabs(sessionKeys);
  return await withTrackedTabCleanup(params.authority, async () => {
    if (params.isCurrent?.() === false) {
      return 0;
    }
    const { dashboardClosed, durable } = params.authority.runtime
      ? await prepareTrackedTabCleanup({ ...params, sessionKeys: [...sessionKeys] })
      : { dashboardClosed: 0, durable: [] };
    if (!durable || !isCleanupCurrent(params)) {
      return dashboardClosed;
    }
    const volatileTabs: VolatileTab[] = [];
    for (const sessionKey of sessionKeys) {
      volatileTabs.push(...(volatile.get(sessionKey) ?? []));
    }
    const tabs = [...durable.filter((tab) => sessionKeys.has(tab.sessionKey)), ...volatileTabs];
    return (
      dashboardClosed +
      (await closeTrackedTabs(tabs, {
        ...params,
        cleanupKind: "lifecycle",
      }))
    );
  });
}

export async function sweepTrackedBrowserTabs(
  input: CloseParams & {
    now?: number;
    idleMs?: number;
    maxTabsPerSession?: number;
    ordinaryCleanup?: boolean;
    sessionFilter?: (sessionKey: string) => boolean;
    capSessionFilter?: (sessionKey: string) => boolean;
    capTrackedSince?: number;
    capCarriedSessions?: Set<string>;
  },
): Promise<number> {
  const params = {
    ...input,
    authority: captureBrowserSessionTabAuthority(input.authority),
  };
  const volatile =
    params.ordinaryCleanup === false ? [] : Array.from(readVolatileTabs().values()).flat();
  return await withTrackedTabCleanup(params.authority, async () => {
    const now = params.now ?? Date.now();
    const { dashboardClosed, durable } = params.authority.runtime
      ? await prepareTrackedTabCleanup(params)
      : { dashboardClosed: 0, durable: [] };
    if (!durable || !isCleanupCurrent(params)) {
      return dashboardClosed;
    }
    const lifecycleOnly = params.ordinaryCleanup === false;
    const select = (candidates: TrackedTab[]) =>
      selectStaleTrackedTabs({
        tabs: candidates,
        authority: params.authority,
        now,
        idleMs: params.idleMs,
        maxTabsPerSession: params.maxTabsPerSession,
        sessionFilter: params.sessionFilter,
        capSessionFilter: params.capSessionFilter,
        capTrackedSince: params.capTrackedSince,
        capCarriedSessions: params.capCarriedSessions,
      });
    const tabs = lifecycleOnly
      ? durable.filter((tab) => !tab.dashboard && tab.cleanupKind === "lifecycle")
      : select([...durable, ...volatile]);
    const capRecheck = (tab: TrackedTab) =>
      !params.sessionFilter ||
      params.sessionFilter(tab.sessionKey) ||
      (tab.kind === "durable" && tab.cleanupKind === "lifecycle")
        ? undefined
        : async () => {
            const current = params.authority.runtime
              ? await readDurableTabs(params.onWarn, params.authority, { readOnly: true })
              : [];
            const sessionTabs = [
              ...current.filter((entry) => entry.sessionKey === tab.sessionKey),
              ...(readVolatileTabs(new Set([tab.sessionKey])).get(tab.sessionKey) ?? []),
            ];
            const identity = trackedTabIdentity(tab);
            return select(sessionTabs).some((entry) => trackedTabIdentity(entry) === identity);
          };
    return (
      dashboardClosed +
      (await closeTrackedTabs(tabs, {
        ...params,
        now,
        cleanupKind: lifecycleOnly ? "lifecycle" : "sweep",
        ...(lifecycleOnly ? {} : { capRecheck }),
      }))
    );
  });
}
