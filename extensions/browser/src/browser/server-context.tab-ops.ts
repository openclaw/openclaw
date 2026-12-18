import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { normalizeOptionalLowercaseString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  assertChromeMcpCdpTransportAllowed,
  resolveCdpControlPolicy,
} from "./cdp-reachability-policy.js";
import { isOperatorOnlyBrowserPageUrl, isSelectableCdpBrowserTarget } from "./cdp-target-filter.js";
import { CDP_JSON_NEW_TIMEOUT_MS } from "./cdp-timeouts.js";
import {
  assertCdpEndpointAllowed,
  fetchJson,
  fetchOk,
  normalizeCdpHttpBaseForJsonEndpoints,
  resolveCdpTabOwnership,
} from "./cdp.helpers.js";
import {
  appendCdpPath,
  createTargetViaCdp,
  normalizeCdpWsUrl,
  waitForCdpCommittedNavigationUrl,
} from "./cdp.js";
import type { CdpActionTimeouts } from "./cdp.js";
import { getChromeMcpModule } from "./chrome-mcp.runtime.js";
import type { BrowserOpenResult } from "./client.types.js";
import type { ResolvedBrowserProfile } from "./config.js";
import { resolveBrowserEngine } from "./engines/registry.js";
import {
  assertBrowserNavigationAllowed,
  assertBrowserNavigationResultAllowed,
  assertChromeMcpNavigationAllowed,
  InvalidBrowserNavigationUrlError,
  requiresInspectableBrowserNavigationRedirectsForUrl,
  withBrowserNavigationPolicy,
} from "./navigation-guard.js";
import { resolveBrowserNavigationPolicy } from "./navigation-policy.js";
import { getBrowserProfileCapabilities } from "./profile-capabilities.js";
import { getPwAiModule } from "./pw-ai-module.js";
import {
  MANAGED_BROWSER_PAGE_TAB_LIMIT,
  OPEN_TAB_DISCOVERY_POLL_MS,
  OPEN_TAB_DISCOVERY_WINDOW_MS,
} from "./server-context.constants.js";
import { assertTabClosed } from "./server-context.selection.js";
import {
  beginInFlightTargetOpen,
  claimInFlightTargetId,
  releaseInFlightTargetId,
  resolveSelectionSessionKey,
  retireStickyTargetId,
  setStickyTargetId,
} from "./server-context.sticky.js";
import type {
  BrowserOperationOptions,
  BrowserServerState,
  BrowserTab,
  ProfileRuntimeState,
  ProfileContext,
} from "./server-context.types.js";
import { browserSessionTabNativeIdentity } from "./session-tab-identity.js";
import { readColdNativeActivity, volatileTabsBySession } from "./session-tab-process-state.js";
import {
  dispatchBrowserTabClose,
  findRetainedBrowserDashboardTab,
  readBrowserDashboardTabs,
} from "./session-tab-store.js";
import { readDurableTabs } from "./session-tab-tracking.js";
import {
  assignTabAlias,
  assignTabAliases,
  normalizeTabLabel,
  resolveBrowserTabOrThrow,
} from "./target-id.js";

type TabOpsDeps = {
  profile: ResolvedBrowserProfile;
  state: () => BrowserServerState;
  runtime: ProfileRuntimeState;
};

type ProfileTabOps = Pick<ProfileContext, "listTabs" | "openTab"> & {
  labelTab: (
    targetId: string,
    label: string,
    options?: BrowserOperationOptions,
  ) => Promise<BrowserTab>;
};

type CdpTarget = {
  id?: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
  type?: string;
};

type ExtensionCdpTarget = CdpTarget & {
  tabId?: unknown;
};

function normalizeWsUrl(raw: string | undefined, cdpBaseUrl: string): string | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    return normalizeCdpWsUrl(raw, cdpBaseUrl);
  } catch {
    return raw;
  }
}

async function readProfileTabLastUsedAt(profileName: string): Promise<Map<string, number>> {
  const profile = normalizeOptionalLowercaseString(profileName);
  const lastUsedByTarget = new Map<string, number>();
  const observe = (targetId: string, lastUsedAt: number) =>
    lastUsedByTarget.set(targetId, Math.max(lastUsedByTarget.get(targetId) ?? 0, lastUsedAt));
  for (const record of await readDurableTabs()) {
    if (
      record.dashboard ||
      (record.profile !== profile && !record.profileAliases?.some((alias) => alias === profile))
    ) {
      continue;
    }
    const observedAt =
      record.interactionTargetKind === "native"
        ? readColdNativeActivity(browserSessionTabNativeIdentity(record))
        : undefined;
    observe(record.nativeTargetId, Math.max(record.lastUsedAt, observedAt ?? 0));
  }
  for (const sessionTabs of volatileTabsBySession().values()) {
    for (const tab of sessionTabs.values()) {
      if (tab.profile === profile) {
        observe(tab.targetId, tab.lastUsedAt);
      }
    }
  }
  return lastUsedByTarget;
}

export function createProfileTabOps({ profile, state, runtime }: TabOpsDeps): ProfileTabOps {
  const cdpHttpBase = normalizeCdpHttpBaseForJsonEndpoints(profile.cdpUrl);
  const capabilities = getBrowserProfileCapabilities(profile);
  const getCdpControlPolicy = () => resolveCdpControlPolicy(profile, state().resolved.ssrfPolicy);
  const getNavigationPolicy = () => resolveBrowserNavigationPolicy(state(), profile);
  const getRemoteCdpActionTimeouts = (): CdpActionTimeouts | undefined => {
    if (profile.cdpIsLoopback && !profile.attachOnly) {
      return undefined;
    }
    const resolved = state().resolved;
    return {
      httpTimeoutMs: resolved.remoteCdpTimeoutMs,
      handshakeTimeoutMs: resolved.remoteCdpHandshakeTimeoutMs,
    };
  };

  const readTabs = async (options?: BrowserOperationOptions): Promise<BrowserTab[]> => {
    if (capabilities.usesChromeMcp) {
      assertChromeMcpCdpTransportAllowed(profile, getCdpControlPolicy());
      const { listChromeMcpTabs } = await getChromeMcpModule();
      return await listChromeMcpTabs(profile.name, profile, options);
    }

    if (capabilities.usesPersistentPlaywright) {
      const mod = await getPwAiModule({ mode: "strict" });
      if (mod) {
        const cdpPolicy = getCdpControlPolicy();
        const resolved = state().resolved;
        const enumerationBudgetMs =
          typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
            ? options.timeoutMs
            : resolved.actionTimeoutMs;
        const timeoutMs = Math.max(enumerationBudgetMs, resolved.remoteCdpHandshakeTimeoutMs);
        await assertCdpEndpointAllowed(profile.cdpUrl, cdpPolicy);
        const pages = await mod.listPagesViaPlaywright({
          cdpUrl: profile.cdpUrl,
          ...(profile.engine ? { engine: profile.engine } : {}),
          cdpPolicy,
          timeoutMs,
          ...(capabilities.requiresCompleteTargetEnumeration
            ? { requireCompleteTargetList: true }
            : {}),
          ...(options?.signal ? { signal: options.signal } : {}),
        });
        const webExtensionTabIds =
          profile.driver === "extension"
            ? await fetchJson<ExtensionCdpTarget[]>(
                appendCdpPath(cdpHttpBase, "/json/list"),
                Math.min(timeoutMs, resolved.remoteCdpTimeoutMs),
                options?.signal ? { signal: options.signal } : undefined,
                cdpPolicy,
              )
                .then(
                  (targets) =>
                    new Map(
                      targets.flatMap((target) =>
                        typeof target.id === "string" &&
                        typeof target.tabId === "number" &&
                        Number.isSafeInteger(target.tabId) &&
                        target.tabId >= 0
                          ? [[target.id, target.tabId] as const]
                          : [],
                      ),
                    ),
                )
                .catch(() => {
                  options?.signal?.throwIfAborted();
                  return new Map<string, number>();
                })
            : undefined;
        return pages
          .filter((p) => isSelectableCdpBrowserTarget(p, options))
          .map((p) => {
            const webExtensionTabId = webExtensionTabIds?.get(p.targetId);
            const tab: BrowserTab = {
              targetId: p.targetId,
              title: p.title,
              url: p.url,
              type: p.type,
            };
            if (webExtensionTabId !== undefined) {
              tab.webExtensionTabId = webExtensionTabId;
            }
            return tab;
          });
      }
    }

    const raw = await fetchJson<CdpTarget[]>(
      appendCdpPath(cdpHttpBase, "/json/list"),
      options?.timeoutMs,
      options?.signal ? { signal: options.signal } : undefined,
      getCdpControlPolicy(),
    );
    const cdpControlPolicy = getCdpControlPolicy();
    const tabs: BrowserTab[] = [];
    for (const t of raw) {
      const tab: BrowserTab = {
        targetId: t.id ?? "",
        title: t.title ?? "",
        url: t.url ?? "",
        wsUrl: normalizeWsUrl(t.webSocketDebuggerUrl, profile.cdpUrl),
        type: t.type,
      };
      if (!tab.targetId || !isSelectableCdpBrowserTarget(tab, options)) {
        continue;
      }
      if (tab.wsUrl) {
        const wsPin = await assertCdpEndpointAllowed(tab.wsUrl, cdpControlPolicy, {
          source: "discovered",
          configuredUrl: profile.cdpUrl,
        });
        if (wsPin?.lookup) {
          tab.wsLookup = wsPin.lookup;
        }
      }
      tabs.push(tab);
    }
    return tabs;
  };

  const listTabs = async (options?: BrowserOperationOptions): Promise<BrowserTab[]> => {
    const tabs = await readTabs(options);
    options?.signal?.throwIfAborted();
    const aliased = assignTabAliases(
      runtime,
      tabs.filter((tab) => !isOperatorOnlyBrowserPageUrl(tab.url)),
      !capabilities.usesChromeMcp &&
        resolveBrowserEngine(profile.engine).descriptor.sessionScope !== "connection",
    );
    if (aliased.length === tabs.length) {
      return aliased;
    }
    const byTargetId = new Map(aliased.map((tab) => [tab.targetId, tab]));
    return tabs.map((tab) => byTargetId.get(tab.targetId) ?? tab);
  };

  const enforceManagedTabLimit = async (
    keepTargetId: string,
    options?: BrowserOperationOptions,
  ): Promise<void> => {
    if (!capabilities.supportsManagedTabLimit || state().resolved.attachOnly || !runtime.running) {
      return;
    }

    const pageTabs = await listTabs(options)
      .then((tabs) => tabs.filter((tab) => (tab.type ?? "page") === "page"))
      .catch(() => [] as BrowserTab[]);
    if (pageTabs.length <= MANAGED_BROWSER_PAGE_TAB_LIMIT) {
      return;
    }

    const retained = await readBrowserDashboardTabs();
    const candidates = pageTabs.filter(
      (tab) =>
        tab.targetId !== keepTargetId &&
        !findRetainedBrowserDashboardTab(tab.targetId, profile.name, retained),
    );
    const excessCount = pageTabs.length - MANAGED_BROWSER_PAGE_TAB_LIMIT;
    const lastUsedByTarget = await readProfileTabLastUsedAt(profile.name);
    const evictionOrder = candidates
      .toReversed()
      .toSorted(
        (left, right) =>
          (lastUsedByTarget.get(left.targetId) ?? 0) - (lastUsedByTarget.get(right.targetId) ?? 0),
      );
    for (const tab of evictionOrder.slice(0, excessCount)) {
      options?.signal?.throwIfAborted();
      await dispatchBrowserTabClose(
        tab.targetId,
        profile.name,
        async () => {
          options?.signal?.throwIfAborted();
          await fetchOk(
            appendCdpPath(cdpHttpBase, `/json/close/${tab.targetId}`),
            undefined,
            undefined,
            getCdpControlPolicy(),
          );
          await assertTabClosed(readTabs, tab.targetId, options);
          retireStickyTargetId(runtime, tab.targetId);
        },
        { skipRetained: true },
      ).catch(() => {});
    }
  };

  const adoptValidatedTab = (
    tab: BrowserTab,
    options?: BrowserOperationOptions & { label?: string; inFlightSelectionToken?: symbol },
  ): BrowserTab => {
    options?.signal?.throwIfAborted();
    const operatorOnly = isOperatorOnlyBrowserPageUrl(tab.url);
    const adopted = operatorOnly
      ? tab
      : assignTabAlias({ profileState: runtime, tab, label: options?.label });
    if (!operatorOnly && !options?.inFlightSelectionToken) {
      setStickyTargetId(runtime, tab.targetId, resolveSelectionSessionKey(options?.sessionKey));
    }
    void enforceManagedTabLimit(tab.targetId, options).catch(() => {});
    return adopted;
  };

  const withTabOwnership = async (
    tab: BrowserTab,
    options?: BrowserOperationOptions & { requireDurableOwnership?: boolean },
  ): Promise<BrowserOpenResult> => {
    if (resolveBrowserEngine(profile.engine).descriptor.sessionScope === "connection") {
      if (options?.requireDurableOwnership) {
        throw new Error("Connection-scoped browser pages cannot be retained by a dashboard.");
      }
      return {
        ...tab,
        ownership: { status: "non-durable", reason: "browser-identity-unavailable" },
      };
    }
    const cdpTimeouts = getRemoteCdpActionTimeouts();
    const ownership = await resolveCdpTabOwnership({
      profileName: profile.name,
      cdpUrl: profile.cdpUrl,
      nativeTargetId: tab.targetId,
      signal: options?.signal,
      timeoutMs: cdpTimeouts?.httpTimeoutMs,
      ssrfPolicy: getCdpControlPolicy(),
    });
    if (options?.requireDurableOwnership && ownership.status !== "durable") {
      throw new Error("Browser could not verify durable ownership for the new dashboard tab");
    }
    return { ...tab, ownership };
  };

  const openTab: ProfileTabOps["openTab"] = async (url, opts) => {
    opts?.signal?.throwIfAborted();
    const normalizedLabel = opts?.label === undefined ? undefined : normalizeTabLabel(opts.label);
    let ssrfPolicyOpts = {
      ...getNavigationPolicy(),
      ...(opts?.includeOperatorPages ? { allowOperatorPages: true as const } : {}),
    };
    const cdpPolicy = getCdpControlPolicy();
    const cleanupTimeoutMs = state().resolved.remoteCdpTimeoutMs;
    const selectionSessionKey = resolveSelectionSessionKey(opts?.sessionKey);
    const externalInFlightToken = opts?.inFlightSelectionToken;
    const inFlightToken = externalInFlightToken ?? Symbol("openTab");
    const adoptOwnedTab = async (tab: BrowserTab) =>
      adoptValidatedTab(await withTabOwnership(tab, opts), { ...opts, label: normalizedLabel });

    if (capabilities.usesChromeMcp) {
      await assertChromeMcpNavigationAllowed({ url, ...ssrfPolicyOpts });
      assertChromeMcpCdpTransportAllowed(profile, cdpPolicy);
      const { openChromeMcpTab } = await getChromeMcpModule();
      const cdpTimeouts = getRemoteCdpActionTimeouts();
      const finishCreate = beginInFlightTargetOpen(runtime, selectionSessionKey);
      let page: BrowserTab;
      try {
        page = await openChromeMcpTab(profile.name, url, profile, {
          signal: opts?.signal,
          timeoutMs: opts?.timeoutMs,
          cdpPolicy,
          ...(cdpTimeouts ? { cdpTimeouts } : {}),
        });
        claimInFlightTargetId(runtime, inFlightToken, page.targetId, selectionSessionKey);
      } finally {
        finishCreate();
      }
      try {
        await assertBrowserNavigationResultAllowed({ url: page.url, ...ssrfPolicyOpts });
        return adoptValidatedTab(page, { ...opts, label: normalizedLabel });
      } catch (openError) {
        releaseInFlightTargetId(runtime, inFlightToken);
        throw openError;
      } finally {
        if (!externalInFlightToken) {
          releaseInFlightTargetId(runtime, inFlightToken);
        }
      }
    }

    const settleFailedRawCdpTarget = async (targetId: string) => {
      await fetchOk(
        appendCdpPath(cdpHttpBase, `/json/close/${encodeURIComponent(targetId)}`),
        cleanupTimeoutMs,
        undefined,
        cdpPolicy,
      ).catch(() => {});
      try {
        await assertTabClosed(readTabs, targetId, {
          timeoutMs: cleanupTimeoutMs,
        });
      } catch {
        claimInFlightTargetId(runtime, Symbol("unconfirmedFailedOpenTarget"), targetId);
      }
    };
    let createdTargetId: string | undefined;
    let closeCreatedPage: (() => Promise<void>) | undefined;
    try {
      const chromium = resolveBrowserEngine(profile.engine).descriptor.id === "chromium";
      const headless =
        chromium &&
        (runtime.running?.headless ?? (await runtime.externalBrowserMode?.headless)) === true;
      opts?.signal?.throwIfAborted();
      const trackAudio = chromium && opts?.muted !== undefined;
      if (
        trackAudio ||
        capabilities.usesPersistentPlaywright ||
        headless ||
        ssrfPolicyOpts.assertNavigationCurrent
      ) {
        const mod = await getPwAiModule({ mode: "strict" });
        if (mod) {
          const finishCreate = beginInFlightTargetOpen(runtime, selectionSessionKey);
          let page: Awaited<ReturnType<typeof mod.createPageViaPlaywright>>;
          try {
            page = await mod.createPageViaPlaywright({
              cdpUrl: profile.cdpUrl,
              ...(profile.engine ? { engine: profile.engine } : {}),
              url,
              cdpPolicy,
              ...(trackAudio && { muted: opts.muted }),
              ...(headless ? { headless: true } : {}),
              ...(opts?.signal ? { signal: opts.signal } : {}),
              ...(opts?.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
              onTargetCreated: (provisionalTargetId) => {
                createdTargetId = provisionalTargetId;
                claimInFlightTargetId(
                  runtime,
                  inFlightToken,
                  provisionalTargetId,
                  selectionSessionKey,
                );
                finishCreate();
              },
              ...ssrfPolicyOpts,
            });
            closeCreatedPage = page.close;
            createdTargetId = page.targetId;
            claimInFlightTargetId(runtime, inFlightToken, page.targetId, selectionSessionKey);
          } finally {
            finishCreate();
          }
          return await adoptOwnedTab({
            targetId: page.targetId,
            title: page.title,
            url: page.url,
            type: page.type,
          });
        }
        if (ssrfPolicyOpts.assertNavigationCurrent) {
          ssrfPolicyOpts = withBrowserNavigationPolicy(state().resolved.ssrfPolicy, {
            browserProxyMode: ssrfPolicyOpts.browserProxyMode,
            allowOperatorPages: ssrfPolicyOpts.allowOperatorPages,
          });
        }
      }

      if (requiresInspectableBrowserNavigationRedirectsForUrl(url, ssrfPolicyOpts.ssrfPolicy)) {
        throw new InvalidBrowserNavigationUrlError(
          "Navigation blocked: strict browser SSRF policy requires Playwright-backed redirect-hop inspection",
        );
      }

      await assertBrowserNavigationAllowed({ url, ...ssrfPolicyOpts });
      const cdpActionTimeouts = getRemoteCdpActionTimeouts();
      let finishCdpCreate: (() => void) | undefined = beginInFlightTargetOpen(
        runtime,
        selectionSessionKey,
      );
      const ensureCdpCreateOpen = () => {
        finishCdpCreate ??= beginInFlightTargetOpen(runtime, selectionSessionKey);
      };
      const releaseCdpCreate = () => {
        finishCdpCreate?.();
        finishCdpCreate = undefined;
      };
      let createdViaCdp: Awaited<ReturnType<typeof createTargetViaCdp>> | null = null;
      try {
        createdViaCdp = await createTargetViaCdp({
          cdpUrl: profile.cdpUrl,
          url,
          cdpPolicy,
          ssrfPolicy: ssrfPolicyOpts.ssrfPolicy,
          waitForNavigationResult: true,
          ...(ssrfPolicyOpts.allowOperatorPages ? { allowOperatorPages: true } : {}),
          ...(cdpActionTimeouts ? { timeouts: cdpActionTimeouts } : {}),
          ...(opts?.signal ? { signal: opts.signal } : {}),
          onTargetCreateStart: ensureCdpCreateOpen,
          onTargetCreated: (targetId) => {
            createdTargetId = targetId;
            claimInFlightTargetId(runtime, inFlightToken, targetId, selectionSessionKey);
            releaseCdpCreate();
          },
          onTargetFailed: async (failedTargetId) => {
            if (createdTargetId === failedTargetId) {
              createdTargetId = undefined;
            }
            await settleFailedRawCdpTarget(failedTargetId);
          },
        }).catch(() => null);
        if (createdViaCdp?.targetId) {
          createdTargetId = createdViaCdp.targetId;
          claimInFlightTargetId(
            runtime,
            inFlightToken,
            createdViaCdp.targetId,
            selectionSessionKey,
          );
        }
      } finally {
        releaseCdpCreate();
      }
      opts?.signal?.throwIfAborted();
      if (!createdViaCdp && createdTargetId) {
        const failedCdpTargetId = createdTargetId;
        createdTargetId = undefined;
        await settleFailedRawCdpTarget(failedCdpTargetId);
      }

      if (createdViaCdp) {
        if (createdViaCdp.finalUrl) {
          await assertBrowserNavigationResultAllowed({
            url: createdViaCdp.finalUrl,
            ...ssrfPolicyOpts,
          });
          const deadline = performance.now() + OPEN_TAB_DISCOVERY_WINDOW_MS;
          while (performance.now() < deadline) {
            opts?.signal?.throwIfAborted();
            const tabs = await readTabs(opts).catch(() => [] as BrowserTab[]);
            const found = tabs.find((t) => t.targetId === createdViaCdp.targetId);
            if (found) {
              await assertBrowserNavigationResultAllowed({ url: found.url, ...ssrfPolicyOpts });
              return await adoptOwnedTab({ ...found, url: createdViaCdp.finalUrl });
            }
            await sleepWithAbort(OPEN_TAB_DISCOVERY_POLL_MS, opts?.signal);
          }
          opts?.signal?.throwIfAborted();
        }
        return await withTabOwnership(
          {
            targetId: createdViaCdp.targetId,
            title: "",
            url: createdViaCdp.finalUrl || url,
            type: "page",
          },
          opts,
        );
      }

      const encoded = encodeURIComponent(url);
      const endpointUrl = new URL(appendCdpPath(cdpHttpBase, "/json/new"));
      const endpoint = endpointUrl.search
        ? (() => {
            endpointUrl.searchParams.set("url", url);
            return endpointUrl.toString();
          })()
        : `${endpointUrl.toString()}?${encoded}`;
      opts?.signal?.throwIfAborted();
      const finishJsonNewCreate = beginInFlightTargetOpen(runtime, selectionSessionKey);
      let created: CdpTarget;
      try {
        created = await fetchJson<CdpTarget>(
          endpoint,
          cdpActionTimeouts?.httpTimeoutMs ?? CDP_JSON_NEW_TIMEOUT_MS,
          {
            method: "PUT",
          },
          getCdpControlPolicy(),
        ).catch(async (err: unknown) => {
          if (String(err).includes("HTTP 405")) {
            return await fetchJson<CdpTarget>(
              endpoint,
              cdpActionTimeouts?.httpTimeoutMs ?? CDP_JSON_NEW_TIMEOUT_MS,
              undefined,
              getCdpControlPolicy(),
            );
          }
          throw err;
        });
        createdTargetId = created.id;
        if (created.id) {
          claimInFlightTargetId(runtime, inFlightToken, created.id, selectionSessionKey);
        }
      } finally {
        finishJsonNewCreate();
      }
      opts?.signal?.throwIfAborted();
      if (!created.id) {
        throw new Error("Failed to open tab (missing id)");
      }
      const resolvedUrl = created.url ?? url;
      if (!isSelectableCdpBrowserTarget({ url: resolvedUrl, type: created.type }, opts)) {
        throw new Error("Failed to open tab (non-selectable target)");
      }
      await assertBrowserNavigationResultAllowed({ url: resolvedUrl, ...ssrfPolicyOpts });
      const wsUrl = normalizeWsUrl(created.webSocketDebuggerUrl, profile.cdpUrl);
      const wsPin = wsUrl
        ? await assertCdpEndpointAllowed(wsUrl, getCdpControlPolicy(), {
            source: "discovered",
            configuredUrl: profile.cdpUrl,
          })
        : undefined;
      const committedUrl = wsUrl
        ? await waitForCdpCommittedNavigationUrl({
            wsUrl,
            configuredCdpUrl: profile.cdpUrl,
            cdpPolicy: getCdpControlPolicy(),
            requestedUrl: url,
            signal: opts?.signal,
            timeouts: cdpActionTimeouts,
          })
        : undefined;
      opts?.signal?.throwIfAborted();
      if (committedUrl) {
        await assertBrowserNavigationResultAllowed({ url: committedUrl, ...ssrfPolicyOpts });
      }
      const opened = await withTabOwnership(
        {
          targetId: created.id,
          title: created.title ?? "",
          url: committedUrl || resolvedUrl,
          wsUrl,
          ...(wsPin?.lookup ? { wsLookup: wsPin.lookup } : {}),
          type: created.type,
        },
        opts,
      );
      return committedUrl ? adoptValidatedTab(opened, { ...opts, label: normalizedLabel }) : opened;
    } catch (openError) {
      const finishRollback =
        closeCreatedPage || createdTargetId
          ? beginInFlightTargetOpen(runtime, selectionSessionKey)
          : undefined;
      try {
        if (closeCreatedPage) {
          await closeCreatedPage().catch(() => {});
        } else if (createdTargetId) {
          await settleFailedRawCdpTarget(createdTargetId);
        }
      } finally {
        releaseInFlightTargetId(runtime, inFlightToken);
        finishRollback?.();
      }
      throw openError;
    } finally {
      if (!externalInFlightToken) {
        releaseInFlightTargetId(runtime, inFlightToken);
      }
    }
  };

  const labelTab = async (
    targetId: string,
    label: string,
    options?: BrowserOperationOptions,
  ): Promise<BrowserTab> => {
    const normalizedLabel = normalizeTabLabel(label);
    const tabs = await listTabs(options);
    const tab = resolveBrowserTabOrThrow(targetId, tabs);
    return assignTabAlias({ profileState: runtime, tab, label: normalizedLabel });
  };

  return {
    listTabs,
    openTab,
    labelTab,
  };
}
