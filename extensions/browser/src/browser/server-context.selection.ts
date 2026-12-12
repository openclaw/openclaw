import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage, type SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import { assertChromeMcpCdpTransportAllowed } from "./cdp-reachability-policy.js";
import { isOperatorOnlyBrowserPageUrl } from "./cdp-target-filter.js";
import { fetchOk, normalizeCdpHttpBaseForJsonEndpoints } from "./cdp.helpers.js";
import { appendCdpPath } from "./cdp.js";
import { getChromeMcpModule } from "./chrome-mcp.runtime.js";
import type { ResolvedBrowserProfile } from "./config.js";
import { BrowserError, BrowserTabNotFoundError } from "./errors.js";
import { getBrowserProfileCapabilities } from "./profile-capabilities.js";
import { getPwAiModule } from "./pw-ai-module.js";
import { getBrowserRequestScope, noteBrowserPageAccess } from "./request-scope.js";
import {
  CLOSE_TAB_VERIFY_POLL_MS,
  CLOSE_TAB_VERIFY_WINDOW_MS,
  OPEN_TAB_DISCOVERY_POLL_MS,
  OPEN_TAB_DISCOVERY_WINDOW_MS,
} from "./server-context.constants.js";
import { getProfileLifecycle } from "./server-context.lifecycle.js";
import {
  getStickyTargetId,
  listOtherSessionStickyTargetIds,
  resolveSelectionSessionKey,
  retireStickyTargetId,
  setStickyTargetId,
} from "./server-context.sticky.js";
import type {
  BrowserTab,
  BrowserOperationOptions,
  BrowserTabTargetOptions,
  EnsureTabAvailableOptions,
  ProfileContext,
  ProfileRuntimeState,
} from "./server-context.types.js";
import { dispatchBrowserTabClose } from "./session-tab-store.js";
import { readTrackedBrowserTabOwnersForProfile } from "./session-tab-tracking.js";
import { resolveBrowserTabOrThrow, resolveTargetIdFromTabs } from "./target-id.js";

type SelectionDeps = {
  profile: ResolvedBrowserProfile;
  runtime: ProfileRuntimeState;
  getCdpControlPolicy: () => SsrFPolicy;
  listTabs: (options?: BrowserOperationOptions) => Promise<BrowserTab[]>;
  openTab: (url: string, options?: BrowserOperationOptions) => Promise<BrowserTab>;
};

type SelectionOps = Pick<ProfileContext, "ensureTabAvailable" | "focusTab" | "closeTab">;

function mergeOpenedTabSnapshot(
  tabs: BrowserTab[],
  openedTab: BrowserTab | undefined,
): BrowserTab[] {
  if (!openedTab) {
    return tabs;
  }
  const index = tabs.findIndex((tab) => tab.targetId === openedTab.targetId);
  if (index < 0) {
    return [...tabs, openedTab];
  }
  const listedTab = tabs[index];
  if (!listedTab || listedTab.wsUrl || !openedTab.wsUrl) {
    return tabs;
  }
  const merged = tabs.slice();
  merged[index] = {
    ...listedTab,
    wsUrl: openedTab.wsUrl,
    ...(openedTab.wsLookup ? { wsLookup: openedTab.wsLookup } : {}),
  };
  return merged;
}

export function createProfileSelectionOps({
  profile,
  runtime,
  getCdpControlPolicy,
  listTabs,
  openTab,
}: SelectionDeps): SelectionOps {
  const cdpHttpBase = normalizeCdpHttpBaseForJsonEndpoints(profile.cdpUrl);
  const capabilities = getBrowserProfileCapabilities(profile);

  const ensureTabAvailable = async (
    targetId?: string,
    options?: EnsureTabAvailableOptions,
  ): Promise<BrowserTab> => {
    options?.signal?.throwIfAborted();
    const sessionKey = resolveSelectionSessionKey(options?.sessionKey);
    const currentStickyTargetId = () => getStickyTargetId(runtime, sessionKey);
    const ownSessionTargetIds = new Set<string>();
    const trackedOtherSessionTargetIds = new Set<string>();
    if (sessionKey && targetId === undefined && !currentStickyTargetId()) {
      const trackedOwners = await readTrackedBrowserTabOwnersForProfile(profile.name);
      options?.signal?.throwIfAborted();
      for (const [trackedTargetId, owners] of trackedOwners.entries()) {
        if (owners.has(sessionKey)) {
          ownSessionTargetIds.add(trackedTargetId);
        } else if (owners.size > 0) {
          trackedOtherSessionTargetIds.add(trackedTargetId);
        }
      }
    }
    const eligibleSessionTabs = (tabs: BrowserTab[]) => {
      if (!sessionKey || targetId !== undefined || currentStickyTargetId()) {
        return tabs;
      }
      const otherStickyTargetIds = listOtherSessionStickyTargetIds(runtime, sessionKey);
      if (trackedOtherSessionTargetIds.size === 0 && otherStickyTargetIds.size === 0) {
        return tabs;
      }
      return tabs.filter(
        (tab) =>
          ownSessionTargetIds.has(tab.targetId) ||
          (!trackedOtherSessionTargetIds.has(tab.targetId) &&
            !otherStickyTargetIds.has(tab.targetId)),
      );
    };

    let lastNonEmptyTabs: BrowserTab[] = [];
    let lastListError: unknown;
    let sawSuccessfulList = false;
    let openedTab: BrowserTab | undefined;

    const readTabs = async (): Promise<BrowserTab[]> => {
      try {
        const tabs = await listTabs(options);
        options?.signal?.throwIfAborted();
        sawSuccessfulList = true;
        if (tabs.length > 0) {
          lastNonEmptyTabs = tabs;
        }
        return tabs;
      } catch (err) {
        options?.signal?.throwIfAborted();
        lastListError = err;
        return [];
      }
    };

    const openImplicitTab = async (): Promise<BrowserTab> => {
      noteBrowserPageAccess("startedOrOpened");
      const opened = await openTab("about:blank", options);
      const trackImplicitOpenedTab = getBrowserRequestScope()?.trackImplicitOpenedTab;
      if (trackImplicitOpenedTab && sessionKey) {
        await trackImplicitOpenedTab(
          { ...opened, resolvedProfile: profile.name },
          async (openedTargetId) => {
            await closeTab(openedTargetId, { timeoutMs: options?.timeoutMs });
          },
        );
      }
      return opened;
    };

    const openWhenConfirmedEmpty = async (tabs: BrowserTab[]): Promise<void> => {
      if (targetId !== undefined || currentStickyTargetId()) {
        return;
      }
      const eligibleCurrent = eligibleSessionTabs(tabs);
      const eligibleObserved = eligibleSessionTabs(lastNonEmptyTabs);
      if (
        !openedTab &&
        sawSuccessfulList &&
        eligibleObserved.length === 0 &&
        eligibleCurrent.length === 0
      ) {
        openedTab = await openImplicitTab();
      }
    };

    const candidateTabs = (tabs: BrowserTab[]) =>
      capabilities.supportsPerTabWs ? tabs.filter((tab) => Boolean(tab.wsUrl)) : tabs;
    const canResolveSelection = (tabs: BrowserTab[]) => {
      const desiredTargetId =
        targetId ?? openedTab?.targetId ?? currentStickyTargetId() ?? undefined;
      if (!desiredTargetId) {
        return eligibleSessionTabs(tabs).length > 0;
      }
      if (targetId === undefined) {
        return tabs.some((tab) => tab.targetId === desiredTargetId);
      }
      const resolved = resolveTargetIdFromTabs(desiredTargetId, tabs);
      return resolved.ok || resolved.reason === "ambiguous";
    };

    const tabs1 = await readTabs();
    await openWhenConfirmedEmpty(tabs1);

    let listedTabs = capabilities.usesChromeMcp && tabs1.length > 0 ? tabs1 : await readTabs();
    await openWhenConfirmedEmpty(listedTabs);
    let unfilteredTabs = mergeOpenedTabSnapshot(listedTabs, openedTab);
    let candidates = candidateTabs(unfilteredTabs);
    const preservedCanResolveSelection = () =>
      canResolveSelection(mergeOpenedTabSnapshot(lastNonEmptyTabs, openedTab));

    if (
      capabilities.supportsPerTabWs &&
      !canResolveSelection(candidates) &&
      (candidates.length === 0 ||
        canResolveSelection(unfilteredTabs) ||
        preservedCanResolveSelection())
    ) {
      const deadline = performance.now() + OPEN_TAB_DISCOVERY_WINDOW_MS;
      while (performance.now() < deadline) {
        await sleepWithAbort(OPEN_TAB_DISCOVERY_POLL_MS, options?.signal);
        listedTabs = await readTabs();
        await openWhenConfirmedEmpty(listedTabs);
        unfilteredTabs = mergeOpenedTabSnapshot(listedTabs, openedTab);
        candidates = candidateTabs(unfilteredTabs);
        if (canResolveSelection(candidates)) {
          break;
        }
      }
    }

    if (!canResolveSelection(candidates)) {
      // Keep the last useful discovery snapshot across empty or failed relists.
      // Target-id-only fallback is opt-in because only Playwright-backed callers can use it safely.
      const preservedTabs = mergeOpenedTabSnapshot(lastNonEmptyTabs, openedTab);
      const preservedCandidates = candidateTabs(preservedTabs);
      if (canResolveSelection(preservedCandidates)) {
        candidates = preservedCandidates;
      } else if (options?.allowPlaywrightFallback && canResolveSelection(preservedTabs)) {
        candidates = preservedTabs;
      }
    }

    if (candidates.length === 0 && !sawSuccessfulList && lastListError) {
      throw lastListError instanceof Error
        ? lastListError
        : new Error(formatErrorMessage(lastListError));
    }

    // Re-read sticky state after discovery so confident alias migrations performed
    // during listTabs() remain continuous while unmigrated vanished targets still fail.
    const effectiveStickyTargetId = currentStickyTargetId() ?? openedTab?.targetId;
    const selectableCandidates = eligibleSessionTabs(candidates);
    const selectImplicitTab = () => {
      if (ownSessionTargetIds.size > 0) {
        const ownTab =
          selectableCandidates.find(
            (tab) => ownSessionTargetIds.has(tab.targetId) && (tab.type ?? "page") === "page",
          ) ?? selectableCandidates.find((tab) => ownSessionTargetIds.has(tab.targetId));
        if (ownTab) {
          return ownTab;
        }
      }
      return (
        selectableCandidates.find((tab) => (tab.type ?? "page") === "page") ??
        selectableCandidates.at(0)
      );
    };
    // Sticky selection is an identity promise: a missing target requires a fresh
    // explicit choice. Without one, prefer the session's own or unowned page tabs.
    let chosen = targetId
      ? resolveBrowserTabOrThrow(targetId, candidates)
      : effectiveStickyTargetId
        ? candidates.find((tab) => tab.targetId === effectiveStickyTargetId)
        : selectImplicitTab();

    // If a sibling session claimed the last unowned candidate while this first-use
    // call awaited discovery, open a separate page instead of adopting that tab.
    if (
      !chosen &&
      targetId === undefined &&
      sessionKey &&
      !effectiveStickyTargetId &&
      sawSuccessfulList
    ) {
      chosen = await openImplicitTab();
    }

    if (!chosen) {
      throw new BrowserTabNotFoundError({ input: targetId ?? effectiveStickyTargetId });
    }
    // Operator-only pages never become the implicit tab for agent calls without a targetId.
    if (
      !isOperatorOnlyBrowserPageUrl(chosen.url) &&
      !(options?.preserveWarmup && getProfileLifecycle(runtime).addressWarmupOnly)
    ) {
      setStickyTargetId(runtime, chosen.targetId, sessionKey);
    }
    return chosen;
  };

  const resolveTabOrThrow = async (targetId: string, options?: BrowserTabTargetOptions) => {
    const tabs = await listTabs(options);
    return resolveBrowserTabOrThrow(targetId, tabs, options?.exactTargetId);
  };

  // /json/close answers 200 "Target is closing" once Chrome has requested the close,
  // not once the page is gone, so confirm the target left the list before reporting success.
  const assertTabClosed = async (
    targetId: string,
    options?: BrowserTabTargetOptions,
  ): Promise<void> => {
    const deadline = performance.now() + CLOSE_TAB_VERIFY_WINDOW_MS;
    for (;;) {
      let stillOpen: boolean;
      try {
        stillOpen = (await listTabs(options)).some((tab) => tab.targetId === targetId);
      } catch (error) {
        options?.signal?.throwIfAborted();
        // A failed listing (timeout, 429, policy) proves nothing about the tab. Accepted edge:
        // a browser that exited with its last tab also lands here and reports this error.
        throw new BrowserError(
          `Close was requested but tab ${targetId} may still be open: ` +
            `the tab list could not be read (${formatErrorMessage(error)}). ` +
            "Confirm the tab's state in the browser, or ask the user to, before closing again.",
          500,
          { cause: error },
        );
      }
      if (!stillOpen) {
        return;
      }
      if (performance.now() >= deadline) {
        throw new BrowserError(
          `Browser did not close tab ${targetId}: it is still open after the close request. ` +
            "A page prompt such as a beforeunload dialog may be blocking it; resolve the prompt " +
            "in the browser (or ask the user to), then retry close.",
        );
      }
      await sleepWithAbort(CLOSE_TAB_VERIFY_POLL_MS, options?.signal);
    }
  };

  const prepareTabOperation = async (
    action: "focus" | "close",
    resolvedTargetId: string,
    options?: BrowserTabTargetOptions,
  ): Promise<() => Promise<void>> => {
    if (capabilities.usesChromeMcp) {
      assertChromeMcpCdpTransportAllowed(profile, getCdpControlPolicy());
      const mod = await getChromeMcpModule();
      const run = action === "focus" ? mod.focusChromeMcpTab : mod.closeChromeMcpTab;
      return () => run(profile.name, resolvedTargetId, profile, options);
    }

    const assertCurrent = action === "focus" ? options?.assertCurrent : undefined;
    if (capabilities.usesPersistentPlaywright || assertCurrent) {
      const mod = await getPwAiModule({ mode: "strict" });
      if (mod) {
        const run =
          action === "focus"
            ? mod.focusPageByTargetIdViaPlaywright
            : mod.closePageByTargetIdViaPlaywright;
        return () =>
          run({
            cdpUrl: profile.cdpUrl,
            targetId: resolvedTargetId,
            cdpPolicy: getCdpControlPolicy(),
            ...(options?.signal ? { signal: options.signal } : {}),
            ...(assertCurrent ? { assertCurrent } : {}),
          });
      }
      if (assertCurrent) {
        throw new Error("Playwright focus is unavailable for this dashboard tab");
      }
    }

    return async () => {
      await fetchOk(
        appendCdpPath(
          cdpHttpBase,
          `/json/${action === "focus" ? "activate" : "close"}/${resolvedTargetId}`,
        ),
        undefined,
        options?.signal ? { signal: options.signal } : undefined,
        getCdpControlPolicy(),
      );
      if (action === "close") {
        await assertTabClosed(resolvedTargetId, options);
      }
    };
  };

  const focusTab = async (targetId: string, options?: BrowserTabTargetOptions): Promise<void> => {
    const tab = await resolveTabOrThrow(targetId, options);
    const focus = await prepareTabOperation("focus", tab.targetId, options);
    options?.signal?.throwIfAborted();
    await focus();
    if (!isOperatorOnlyBrowserPageUrl(tab.url)) {
      setStickyTargetId(runtime, tab.targetId, resolveSelectionSessionKey(options?.sessionKey));
    }
  };

  const closeTab = async (targetId: string, options?: BrowserTabTargetOptions): Promise<string> => {
    const resolvedTargetId = (await resolveTabOrThrow(targetId, options)).targetId;
    const close = await prepareTabOperation("close", resolvedTargetId, options);
    options?.signal?.throwIfAborted();
    await dispatchBrowserTabClose(resolvedTargetId, profile.name, () => {
      options?.signal?.throwIfAborted();
      return close();
    });

    // Retire only the closed sticky identity; otherwise an unprovable session
    // handle can block every later targetless action.
    retireStickyTargetId(runtime, resolvedTargetId);
    return resolvedTargetId;
  };

  return {
    ensureTabAvailable,
    focusTab,
    closeTab,
  };
}
