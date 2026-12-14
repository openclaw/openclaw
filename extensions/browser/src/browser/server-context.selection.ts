import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage, type SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import { assertChromeMcpCdpTransportAllowed } from "./cdp-reachability-policy.js";
import { isOperatorOnlyBrowserPageUrl } from "./cdp-target-filter.js";
import { fetchOk, normalizeCdpHttpBaseForJsonEndpoints } from "./cdp.helpers.js";
import { appendCdpPath } from "./cdp.js";
import { getChromeMcpModule } from "./chrome-mcp.runtime.js";
import type { ResolvedBrowserProfile } from "./config.js";
import { resolveBrowserEngine } from "./engines/registry.js";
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
  claimInFlightTargetId,
  getStickyTargetId,
  listOtherSessionInFlightTargetIds,
  listOtherSessionStickyTargetIds,
  releaseInFlightTargetId,
  resolveSelectionSessionKey,
  retireStickyTargetId,
  setStickyTargetId,
  waitForOtherInFlightTargetCreations,
} from "./server-context.sticky.js";
import type {
  BrowserTab,
  BrowserOperationOptions,
  BrowserTabTargetOptions,
  EnsureTabAvailableOptions,
  ProfileContext,
  ProfileRuntimeState,
} from "./server-context.types.js";
import { rememberDurableTabAliases } from "./session-tab-ephemeral-aliases.js";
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
    const inFlightSelectionToken = Symbol("ensureTabAvailable");
    const engineAdapter = resolveBrowserEngine(profile.engine);
    const ownSessionTargetIds = new Set<string>();
    const trackedOtherSessionTargetIds = new Set<string>();
    let durableOpaqueRecords: Awaited<
      ReturnType<typeof readTrackedBrowserTabOwnersForProfile>
    >["durableOpaqueRecords"] = [];
    let resolvedDurableOpaqueHandles = false;
    let durableOwnershipAvailable = true;
    try {
      if (sessionKey && targetId === undefined && !currentStickyTargetId()) {
        const tracked = await readTrackedBrowserTabOwnersForProfile(profile.name);
        options?.signal?.throwIfAborted();
        durableOwnershipAvailable = tracked.durableReadAvailable;
        durableOpaqueRecords = tracked.durableOpaqueRecords;
        for (const [trackedTargetId, owners] of tracked.owners.entries()) {
          if (owners.has(sessionKey)) {
            ownSessionTargetIds.add(trackedTargetId);
          } else if (owners.size > 0) {
            trackedOtherSessionTargetIds.add(trackedTargetId);
          }
        }
      }
      const ensureDurableOpaqueHandlesResolved = async (tabs: BrowserTab[]) => {
        if (
          resolvedDurableOpaqueHandles ||
          !capabilities.usesChromeMcp ||
          !sessionKey ||
          targetId !== undefined ||
          currentStickyTargetId() ||
          durableOpaqueRecords.length === 0 ||
          tabs.length === 0
        ) {
          return;
        }
        resolvedDurableOpaqueHandles = true;
        const mod = await getChromeMcpModule();
        const result = await mod.resolveChromeMcpDurableTargetHandles({
          profileName: profile.name,
          profileOptions: profile,
          tabs,
          durableRecords: durableOpaqueRecords,
          options: {
            signal: options?.signal,
            timeoutMs: options?.timeoutMs,
            cdpPolicy: getCdpControlPolicy(),
          },
        });
        options?.signal?.throwIfAborted();
        if (!result.resolved) {
          durableOwnershipAvailable = false;
        }
        for (const record of durableOpaqueRecords) {
          const handle = result.handlesByNativeTargetId.get(record.nativeTargetId);
          if (!handle) {
            continue;
          }
          rememberDurableTabAliases(
            { sessionKey: record.sessionKey, targetId: handle, profile: record.profile },
            [record.nativeTargetId],
            record.storageKey,
            record.profileAliases,
          );
          if (record.sessionKey === sessionKey) {
            ownSessionTargetIds.add(handle);
          } else {
            trackedOtherSessionTargetIds.add(handle);
          }
        }
      };
      const eligibleSessionTabs = (tabs: BrowserTab[]) => {
        if (!sessionKey || targetId !== undefined || currentStickyTargetId()) {
          return tabs;
        }
        if (!durableOwnershipAvailable) {
          return tabs.filter((tab) => ownSessionTargetIds.has(tab.targetId));
        }
        const otherStickyTargetIds = listOtherSessionStickyTargetIds(runtime, sessionKey);
        const otherInFlightTargetIds = listOtherSessionInFlightTargetIds(runtime, sessionKey);
        if (
          trackedOtherSessionTargetIds.size === 0 &&
          otherStickyTargetIds.size === 0 &&
          otherInFlightTargetIds.size === 0
        ) {
          return tabs;
        }
        return tabs.filter(
          (tab) =>
            ownSessionTargetIds.has(tab.targetId) ||
            (!trackedOtherSessionTargetIds.has(tab.targetId) &&
              !otherStickyTargetIds.has(tab.targetId) &&
              !otherInFlightTargetIds.has(tab.targetId)),
        );
      };

      let lastNonEmptyTabs: BrowserTab[] = [];
      let lastListError: unknown;
      let sawSuccessfulList = false;
      let openedTab: BrowserTab | undefined;

      const readTabs = async (): Promise<BrowserTab[]> => {
        try {
          for (let attempt = 0; ; attempt += 1) {
            const tabs = await listTabs(options);
            if (sessionKey && targetId === undefined && !currentStickyTargetId()) {
              const waited = await waitForOtherInFlightTargetCreations(
                runtime,
                sessionKey,
                options?.signal,
              );
              if (waited && attempt === 0) {
                continue;
              }
            }
            options?.signal?.throwIfAborted();
            await ensureDurableOpaqueHandlesResolved(tabs);
            sawSuccessfulList = true;
            if (tabs.length > 0) {
              const excludedAtRead =
                sessionKey && targetId === undefined && !currentStickyTargetId()
                  ? listOtherSessionInFlightTargetIds(runtime, sessionKey)
                  : undefined;
              lastNonEmptyTabs =
                excludedAtRead && excludedAtRead.size > 0
                  ? tabs.filter((tab) => !excludedAtRead.has(tab.targetId))
                  : tabs;
            }
            return tabs;
          }
        } catch (err) {
          options?.signal?.throwIfAborted();
          lastListError = err;
          return [];
        }
      };

      const assertImplicitAllocationCapacity = (tabs: BrowserTab[]) => {
        const maxPages = engineAdapter.maxPagesPerConnection;
        if (maxPages === undefined) {
          return;
        }
        const openPageCount = Math.max(
          tabs.filter((tab) => (tab.type ?? "page") === "page").length,
          lastNonEmptyTabs.filter((tab) => (tab.type ?? "page") === "page").length,
        );
        if (openPageCount >= maxPages) {
          throw new BrowserError(
            `${engineAdapter.descriptor.label} profile "${profile.name}" supports ${maxPages} page per connection, and its existing page is already in use by another session. Pass an explicit targetId to intentionally share that tab, or use a separate browser profile or connection.`,
          );
        }
      };

      const openImplicitTab = async (tabs: BrowserTab[]): Promise<BrowserTab> => {
        assertImplicitAllocationCapacity(tabs);
        noteBrowserPageAccess("startedOrOpened");
        const opened = await openTab("about:blank", {
          ...options,
          inFlightSelectionToken,
        });
        claimInFlightTargetId(runtime, inFlightSelectionToken, opened.targetId, sessionKey);
        const trackImplicitOpenedTab = getBrowserRequestScope()?.trackImplicitOpenedTab;
        if (trackImplicitOpenedTab && sessionKey) {
          let closeConfirmed = false;
          try {
            await trackImplicitOpenedTab(
              { ...opened, resolvedProfile: profile.name },
              async (openedTargetId) => {
                await closeTab(openedTargetId, {
                  timeoutMs: options?.timeoutMs,
                  exactTargetId: true,
                });
                closeConfirmed = true;
              },
            );
          } catch (registrationError) {
            if (!closeConfirmed) {
              claimInFlightTargetId(
                runtime,
                Symbol("unconfirmedFailedImplicitTarget"),
                opened.targetId,
              );
            }
            throw registrationError;
          }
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
          openedTab = await openImplicitTab(tabs);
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
      let chosen = targetId
        ? resolveBrowserTabOrThrow(targetId, candidates)
        : effectiveStickyTargetId
          ? candidates.find((tab) => tab.targetId === effectiveStickyTargetId)
          : selectImplicitTab();

      if (
        !chosen &&
        targetId === undefined &&
        sessionKey &&
        !effectiveStickyTargetId &&
        sawSuccessfulList &&
        eligibleSessionTabs(unfilteredTabs).length === 0 &&
        eligibleSessionTabs(lastNonEmptyTabs).length === 0
      ) {
        chosen = await openImplicitTab(unfilteredTabs);
      }

      if (!chosen) {
        throw new BrowserTabNotFoundError({ input: targetId ?? effectiveStickyTargetId });
      }
      if (
        !isOperatorOnlyBrowserPageUrl(chosen.url) &&
        !(options?.preserveWarmup && getProfileLifecycle(runtime).addressWarmupOnly)
      ) {
        setStickyTargetId(runtime, chosen.targetId, sessionKey);
      }
      return chosen;
    } finally {
      releaseInFlightTargetId(runtime, inFlightSelectionToken);
    }
  };

  const resolveTabOrThrow = async (targetId: string, options?: BrowserTabTargetOptions) => {
    const tabs = await listTabs(options);
    return resolveBrowserTabOrThrow(targetId, tabs, options?.exactTargetId);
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
        await assertTabClosed(listTabs, resolvedTargetId, options);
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

    retireStickyTargetId(runtime, resolvedTargetId);
    return resolvedTargetId;
  };

  return {
    ensureTabAvailable,
    focusTab,
    closeTab,
  };
}

export async function assertTabClosed(
  listTabs: SelectionDeps["listTabs"],
  targetId: string,
  options?: BrowserTabTargetOptions,
): Promise<void> {
  const deadline = performance.now() + CLOSE_TAB_VERIFY_WINDOW_MS;
  for (;;) {
    let stillOpen: boolean;
    try {
      stillOpen = (await listTabs(options)).some((tab) => tab.targetId === targetId);
    } catch (error) {
      options?.signal?.throwIfAborted();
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
}
