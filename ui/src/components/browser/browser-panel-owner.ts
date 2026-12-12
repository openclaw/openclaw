import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { hasNativeBrowserBridge } from "../../app/native-browser-bridge.ts";
import { postNativeExternalLink } from "../../app/native-link-routing.ts";
import { t } from "../../i18n/index.ts";
import { registerBrowserEnglish } from "../../i18n/locales/en-browser.ts";
import { formatUiError, UserFacingError } from "../../lib/format-error.ts";
import { openExternalUrlSafe } from "../../lib/open-external-url.ts";
import type {
  BrowserLoginAction,
  BrowserOperatorControl,
  BrowserRequestClient,
} from "./browser-client.ts";
import {
  closeBrowserTab,
  focusBrowserTab,
  goBrowserHistory,
  isBrowserEvaluateDisabledError,
  isBrowserNavigationBlockedError,
  navigateBrowser,
  openBrowserTab,
  requestBrowserOperatorControl,
  startBrowser,
} from "./browser-client.ts";
import { createBrowserPanelControl } from "./browser-panel-control.ts";
import { createBrowserPanelDownload, type BrowserPanelDownload } from "./browser-panel-download.ts";
import { BrowserPanelInputOwner } from "./browser-panel-input-owner.ts";
import { createBrowserPanelNative, type BrowserPanelNative } from "./browser-panel-native-owner.ts";
import {
  createBrowserPanelOperations,
  type BrowserPanelHost,
} from "./browser-panel-operation-ownership.ts";
import { BrowserPanelPendingInput } from "./browser-panel-pending-input.ts";
import { createBrowserPanelSnapshot } from "./browser-panel-snapshot.ts";
import {
  initialBrowserPanelState,
  type BrowserPanelMode,
  type BrowserPanelState,
} from "./browser-panel-state.ts";
import { BrowserPanelStream } from "./browser-panel-stream.ts";
import { BrowserPanelViewportOwner } from "./browser-panel-viewport-owner.ts";
import { browserRouteKey, type BrowserRoute } from "./browser-target.ts";
import {
  normalizeBrowserUrlDraft,
  normalizeChromePageUrlDraft,
  resolveBrowserAddressInput,
} from "./browser-url.ts";

registerBrowserEnglish();

export type { BrowserPanelHost } from "./browser-panel-operation-ownership.ts";

/** Synchronous browser navigation, capture and input authority; the view owns its lifetime. */
export function createBrowserPanel(host: BrowserPanelHost, notify: () => void) {
  let activeClient: GatewayBrowserClient | null = null;
  // The shown error came from the person's own action. Passive refreshes and
  // viewport sync keep it visible; the next action or a different error replaces it.
  let errorFromAction = false;
  const operations = createBrowserPanelOperations(host);
  const pendingInput = new BrowserPanelPendingInput();
  const panel = {
    ...initialBrowserPanelState(),
    host,
    get native(): BrowserPanelNative {
      return native;
    },
    operations,
    pendingInput,
    get download(): BrowserPanelDownload {
      return download;
    },
    get input(): BrowserPanelInputOwner {
      return input;
    },
    get stream(): BrowserPanelStream {
      return stream;
    },
    suspendView(): void {
      native.cancelCapture();
      native.presentation.hide();
      input.resetCaptureState();
      invalidateViewOperations();
      if (panel.login || panel.view?.dataUrl.startsWith("blob:")) {
        panel.setState("view", null);
      }
      panel.setState("loading", false);
    },

    setState<Key extends keyof BrowserPanelState>(key: Key, value: BrowserPanelState[Key]): void {
      // Recovery belongs to the displayed failure, not to the next operation.
      if (key === "errorText" && value === null) {
        panel.errorRetry = null;
      }
      if (key === "errorText") {
        errorFromAction = false;
      }
      if (Object.is(panel[key], value)) {
        return;
      }
      if ((key === "view" && value === null) || key === "activeTargetId") {
        stream.close();
      }
      const previousUrl = panel.view?.url;
      Object.assign(panel, { [key]: value });
      if (key === "view" && panel.selectMenu && previousUrl !== panel.view?.url) {
        panel.selectMenu.dismiss();
      }
      if (key === "view" && panel.view) {
        viewport.captured();
      }
      notify();
      if (key === "activeTargetId" || key === "mode") {
        native.presentation.update();
      }
    },

    synchronizeClient(): boolean {
      if (host.client !== activeClient) {
        activeClient = host.client;
        operations.resetRoute();
        panel.resetBrowserState();
        return true;
      }
      return false;
    },

    get unavailableTabText(): string | null {
      const reason = panel.tabs.find(
        (tab) => tab.id === panel.activeTargetId,
      )?.urlUnavailableReason;
      return reason
        ? t(
            reason === "navigation_blocked"
              ? "browser.navigationBlocked"
              : "browser.navigationCheckFailed",
          )
        : null;
    },

    clearUnavailableView(): boolean {
      if (!panel.unavailableTabText) {
        return false;
      }
      invalidateViewOperations();
      panel.setState("view", null);
      panel.setState("loading", false);
      panel.setState("urlDraft", "");
      panel.setState("errorText", null);
      panel.exitCaptureModes();
      return true;
    },

    resetBrowserState(): void {
      panel.setState("login", null);
      invalidateViewOperations();
      panel.setState("running", null);
      panel.setState("canAutoResizeViewport", false);
      const nativeTab = native.activeTab ?? native.tabs[0];
      panel.setState("tabs", native.tabs);
      panel.setState("activeTargetId", nativeTab?.id ?? null);
      panel.setState("view", null);
      panel.setState("loading", false);
      panel.setState("errorText", null);
      panel.setState("noticeText", null);
      panel.setState("mode", "interact");
      panel.setState("strokes", []);
      input.resetCaptureState();
      panel.setState("inspected", null);
      panel.setState("inspectPointer", null);
      panel.urlDraftEditing = false;
      panel.setState("urlDraft", nativeTab?.url ?? "");
      panel.setState("pendingNewTab", false);
      // Re-probe per connection: another gateway may have evaluate enabled.
      panel.setState("evaluateUnavailable", false);
      panel.setState("screenshotUnavailable", false);
      control.reset();
    },

    reportError(error: unknown, retry: (() => Promise<unknown>) | null = null): void {
      const detail = isBrowserNavigationBlockedError(error)
        ? t("browser.navigationBlocked")
        : formatUiError(error);
      panel.setState("errorRetry", retry);
      panel.setState(
        "errorText",
        error instanceof UserFacingError
          ? detail
          : t("browser.errors.requestFailed", { error: detail }),
      );
    },

    async retryEmptyError(): Promise<void> {
      if (!panel.errorText || !host.available || !host.isConnected || !host.browserPanelIsOpen()) {
        return;
      }
      // An explicit retry or refresh is the person's action; it replaces their error.
      errorFromAction = false;
      if (panel.errorRetry) {
        await panel.errorRetry();
      } else if (panel.running === false && !host.fixedTab) {
        await panel.startBrowserNow();
      } else {
        await panel.refreshAll();
      }
    },

    async refreshAll(): Promise<void> {
      const login = panel.login;
      if (login && !login.privateTargetId) {
        return;
      }
      if (login?.privateTargetId && panel.view) {
        return panel.refreshView(login.privateTargetId);
      }
      native.presentation.update();
      const client = operations.captureClient();
      if (!client) {
        return;
      }
      const invocation = operations.beginSnapshot(client);
      if (!errorFromAction) {
        panel.setState("errorText", null);
      }
      if (!native.activeTab && !stream.ownsView(panel.activeTargetId)) {
        panel.setState("loading", true);
      }
      try {
        if (login) {
          const status = await requestBrowserOperatorControl(client, "read");
          if (!invocation.isCurrent() || panel.login !== login) {
            return;
          }
          if (!status.byYou || !status.loginTargetId || !status.privateTargetId) {
            panel.endLoginView();
          } else if (login.pendingAction && login.privateTargetId === status.privateTargetId) {
            await panel.refreshView(status.privateTargetId);
          } else {
            await showLoginPage(status.loginTargetId, status);
          }
          return;
        }
        const snapshot = await snapshots.listTabs(client);
        // Tool results carry raw targets; preserve that selection when the list supplies its alias.
        const selected = snapshot.tabs.find(
          (tab) => tab.id === panel.activeTargetId || tab.targetId === panel.activeTargetId,
        );
        const active =
          selected ?? snapshot.tabs.find((tab) => !tab.urlUnavailableReason) ?? snapshot.tabs[0];
        if (!operations.acceptSnapshot(invocation, panel.activeTargetId, active?.id ?? null)) {
          return;
        }
        panel.setState("running", snapshot.running);
        panel.setState("canAutoResizeViewport", snapshot.canAutoResizeViewport);
        panel.setState(
          "tabs",
          native.mergeRemoteTabs(operations.retainTabSnapshot(client, snapshot.tabs)),
        );
        if (native.activeTab) {
          return;
        }
        // A mutation may adopt the same tab while this snapshot is pending.
        // Reconcile its tab strip, but never let it own document or loading state.
        if (!invocation.isCurrent()) {
          return;
        }
        if (!snapshot.running) {
          panel.setState("view", null);
        }
        if (panel.activeTargetId !== null && !selected) {
          invalidateViewOperations();
          invocation.epoch = operations.epoch;
          panel.setState("view", null);
          panel.exitCaptureModes();
        }
        panel.setState("activeTargetId", active?.id ?? null);
        panel.syncUrlDraft(active?.url ?? "");
        if (active) {
          await panel.refreshView(active.id, invocation.epoch);
        } else {
          panel.setState("view", null);
        }
      } catch (error) {
        if (invocation.isCurrent()) {
          panel.reportError(error);
        }
      } finally {
        if (invocation.isCurrent() && !native.activeTab) {
          panel.setState("loading", false);
        }
      }
    },

    refreshView(targetId: string, epoch = operations.epoch) {
      const client = operations.captureClient();
      if (client) {
        control.probe(client);
      }
      return snapshots.capture(targetId, epoch);
    },

    async runAction(
      action: (client: BrowserRequestClient) => Promise<void>,
      refreshView = true,
      { passive = false }: { passive?: boolean } = {},
    ): Promise<boolean> {
      const client = operations.captureClient();
      if (!client) {
        return false;
      }
      const epoch = operations.epoch;
      const current = () => operations.isLive(epoch, client);
      try {
        if (!passive) {
          panel.setState("errorText", null);
        }
        await action(client);
        if (current() && refreshView) {
          snapshots.scheduleRefresh(epoch, current);
        }
        return current();
      } catch (error) {
        if (!current()) {
          return false;
        }
        if (isBrowserEvaluateDisabledError(error)) {
          panel.setState("evaluateUnavailable", true);
        }
        panel.reportError(error);
        errorFromAction = !passive;
        if (!operations.hasPendingCapture) {
          panel.setState("loading", false);
        }
        return false;
      }
    },

    get observedViewportSize(): { width: number; height: number } | null {
      return viewport.observedViewportSize;
    },

    handleViewportResize(width: number, height: number): void {
      viewport.resize(width, height);
      stream.resize();
    },

    async startBrowserNow(): Promise<void> {
      if (host.fixedTab || !operations.captureClient()) {
        return;
      }
      const epoch = operations.epoch;
      panel.setState("loading", true);
      await panel.runAction(async (actionClient) => {
        await startBrowser(actionClient);
        if (operations.isLive(epoch, actionClient)) {
          await panel.refreshAll();
        }
      }, false);
    },

    async openUrl(url: string, options: { newTab: boolean; native?: boolean }): Promise<void> {
      if (host.fixedTab && (options.newTab || options.native || !panel.activeTargetId)) {
        panel.reportError(t("browser.tabUnavailable"));
        return;
      }
      if (
        hasNativeBrowserBridge() &&
        (options.native || options.newTab || native.activeTab || !panel.activeTargetId)
      ) {
        await native.open(url, options.newTab || !native.activeTab);
        return;
      }
      const client = operations.captureClient();
      if (!client) {
        return;
      }
      const invocation = operations.beginMutation(client);
      panel.setState("loading", true);
      panel.setState("errorText", null);
      panel.setState("pendingNewTab", false);
      let previousNavigationQueued = false;
      try {
        if (options.newTab || !panel.activeTargetId) {
          const tab = await openBrowserTab(client, url);
          if (!invocation.isCurrent()) {
            // An already-created stale tab still belongs in the surviving tab strip.
            await snapshots.refreshTabs(client, operations.survivingInvocation(invocation, client));
            return;
          }
          const nextTargetId = tab?.id ?? panel.activeTargetId;
          if (nextTargetId !== panel.activeTargetId) {
            invalidateViewOperations();
            invocation.epoch = operations.epoch;
            panel.setState("view", null);
            panel.exitCaptureModes();
          }
          panel.setState("activeTargetId", nextTargetId);
        } else {
          // Keep the stable alias as the active handle; navigate may swap the
          // raw target underneath and the alias migrates server-side.
          invalidateViewOperations();
          invocation.epoch = operations.epoch;
          panel.exitCaptureModes();
          const targetId = panel.activeTargetId;
          previousNavigationQueued = operations.hasPendingNavigation(client, targetId);
          await operations.queueNavigation(client, targetId, async () => {
            if (invocation.isCurrent()) {
              await navigateBrowser(client, { url, targetId });
              operations.markNavigationCommitted(client, targetId);
            }
          });
          if (!invocation.isCurrent()) {
            return;
          }
          panel.setState("view", null);
        }
        const refreshed = await snapshots.refreshTabs(client, () => invocation.isCurrent());
        if (refreshed !== "rejected" && invocation.isCurrent() && panel.activeTargetId) {
          const targetId = panel.activeTargetId;
          await panel.refreshView(targetId, invocation.epoch);
          if (!options.newTab && invocation.isCurrent() && panel.view?.targetId === targetId) {
            operations.forgetNavigation(client, targetId);
          }
        }
      } catch (error) {
        if (invocation.isCurrent()) {
          if (previousNavigationQueued && panel.activeTargetId) {
            const targetId = panel.activeTargetId;
            // An earlier queued navigation may already have committed remotely.
            // Recover its actual document without replacing an unchanged view.
            const refreshed = await snapshots.refreshTabs(client, () => invocation.isCurrent());
            const active = panel.tabs.find((tab) => tab.id === targetId);
            if (refreshed === "accepted" && invocation.isCurrent() && active) {
              panel.setState("view", null);
              await panel.refreshView(targetId, invocation.epoch);
              if (invocation.isCurrent() && panel.view?.targetId === targetId) {
                operations.forgetNavigation(client, targetId);
              }
            }
            if (invocation.isCurrent() && operations.hasUnreconciledNavigation(client, targetId)) {
              panel.setState("activeTargetId", null);
              panel.setState("view", null);
              panel.syncUrlDraft("");
            }
          }
          panel.reportError(error);
        }
      } finally {
        if (invocation.isCurrent()) {
          panel.setState("loading", false);
        }
      }
    },

    async selectTab(
      targetId: string,
      route?: BrowserRoute,
      options?: { focusBrowserTab?: boolean },
    ): Promise<void> {
      if (panel.login) {
        return await panel.refreshAll();
      }
      const fixed = host.fixedTab;
      if (
        fixed &&
        ((route && browserRouteKey(route) !== browserRouteKey(fixed)) ||
          (targetId !== fixed.targetId &&
            !panel.tabs.some((tab) => tab.id === targetId && tab.targetId === fixed.targetId)))
      ) {
        return;
      }
      native.cancelPendingActivation(targetId);
      const nativeTab = native.tabs.find((tab) => tab.id === targetId);
      if (nativeTab) {
        invalidateViewOperations();
        panel.exitCaptureModes();
        panel.setState("activeTargetId", targetId);
        panel.setState("view", null);
        panel.setState("urlDraft", nativeTab.url);
        panel.setState("loading", native.activeTab?.loading ?? false);
        panel.setState("errorText", null);
        native.presentation.renew();
        return;
      }
      if (route && browserRouteKey(operations.route) !== browserRouteKey(route)) {
        const controlledClient = panel.controlling ? operations.captureClient() : null;
        if (controlledClient) {
          // Control belongs to the browser being left; hand it back to the agent there.
          void requestBrowserOperatorControl(controlledClient, "release").catch(() => {});
        }
        operations.resetRoute(route);
        panel.resetBrowserState();
      } else if (targetId === panel.activeTargetId && !route) {
        return;
      } else if (
        options?.focusBrowserTab === false &&
        stream.ownsView(panel.activeTargetId) &&
        panel.tabs.find((tab) => tab.id === targetId || tab.targetId === targetId)?.id ===
          panel.activeTargetId
      ) {
        // A newer session result for the tab already streaming here keeps the live view.
        return;
      }
      const client = operations.captureClient();
      const previous = { targetId: panel.activeTargetId, view: panel.view };
      invalidateViewOperations();
      const epoch = operations.epoch;
      panel.setState("activeTargetId", route ? null : targetId);
      panel.setState("view", null);
      panel.exitCaptureModes();
      if (!route && panel.clearUnavailableView()) {
        return;
      }
      const selectionSucceeded = await panel.runAction(async (actionClient) => {
        if (route) {
          // Listing can observe stopped or blocked tabs; focus and capture need a
          // running, accessible tab. A historical target cannot survive a browser restart.
          const refreshed = await snapshots.refreshTabs(actionClient, () =>
            operations.isLive(epoch, actionClient),
          );
          if (!operations.isLive(epoch, actionClient)) {
            return;
          }
          const selected = panel.tabs.find(
            (tab) => tab.id === targetId || tab.targetId === targetId,
          );
          panel.setState(
            "activeTargetId",
            panel.running === false ? null : (selected?.id ?? targetId),
          );
          if (refreshed === "accepted" && panel.running !== false && !selected) {
            throw new Error(t("browser.tabUnavailable"));
          }
          if (panel.clearUnavailableView()) {
            return;
          }
        }
        const selectedTargetId = panel.activeTargetId;
        if (!selectedTargetId) {
          return;
        }
        if (options?.focusBrowserTab !== false) {
          await focusBrowserTab(actionClient, selectedTargetId);
        }
        if (!operations.isLive(epoch, actionClient)) {
          return;
        }
        await panel.refreshView(selectedTargetId, epoch);
        if (
          operations.isLive(epoch, actionClient) &&
          panel.activeTargetId === selectedTargetId &&
          panel.view?.targetId === selectedTargetId
        ) {
          operations.forgetNavigation(actionClient, selectedTargetId);
        }
      }, false);
      if (!selectionSucceeded && operations.isLive(epoch) && panel.activeTargetId === targetId) {
        if (operations.hasPendingNavigation(client, previous.targetId)) {
          // The prior remote document changed while selection failed. Expose an
          // unavailable state instead of restoring a screenshot that no longer owns it.
          panel.setState("activeTargetId", null);
          panel.syncUrlDraft("");
          return;
        }
        panel.setState("activeTargetId", previous.targetId);
        panel.setState("view", previous.view?.dataUrl.startsWith("blob:") ? null : previous.view);
        if (previous.targetId && previous.view?.dataUrl.startsWith("blob:")) {
          await panel.refreshView(previous.targetId);
        }
      }
    },

    async closeTab(targetId: string): Promise<void> {
      if (host.fixedTab) {
        return;
      }
      if (native.tabs.some((tab) => tab.id === targetId)) {
        await native.send({ type: "close", tabId: targetId });
        return;
      }
      await panel.runAction(async (client) => {
        const epoch = operations.epoch;
        await closeBrowserTab(client, targetId);
        operations.forgetNavigation(client, targetId);
        if (!operations.isLive(epoch, client)) {
          if (operations.isLive(operations.epoch, client)) {
            await panel.refreshAll();
          }
          return;
        }
        // DELETE already committed; a failed tab snapshot must not resurrect its
        // target or make the next screenshot address a tab that no longer exists.
        panel.setState(
          "tabs",
          panel.tabs.filter((tab) => tab.id !== targetId),
        );
        const snapshot = await snapshots.refreshTabs(client, () =>
          operations.isLive(epoch, client),
        );
        if (!operations.isLive(epoch, client)) {
          return;
        }
        if (panel.activeTargetId !== targetId) {
          if (snapshot !== "rejected" && !operations.hasPendingCapture) {
            panel.setState("loading", false);
          }
          return;
        }
        const next = panel.tabs.find((tab) => !tab.urlUnavailableReason) ?? panel.tabs[0] ?? null;
        if (next?.kind === "native") {
          await panel.selectTab(next.id);
          return;
        }
        invalidateViewOperations();
        panel.setState("activeTargetId", next?.id ?? null);
        panel.setState("view", null);
        panel.exitCaptureModes();
        if (next) {
          await panel.refreshView(next.id);
        } else {
          panel.setState("loading", false);
        }
      }, false);
      await host.updateComplete;
    },

    checkLoginRequest(client: BrowserRequestClient): void {
      control.probe(client, true);
    },

    async acceptLoginRequest(
      client: BrowserRequestClient,
      sourceTargetId: string,
      current: BrowserOperatorControl,
    ): Promise<void> {
      if (panel.login || !host.sessionKey || host.dashboardTarget) {
        return;
      }
      invalidateViewOperations();
      panel.exitCaptureModes();
      panel.setState("view", null);
      panel.setState("activeTargetId", null);
      panel.setState("errorText", null);
      panel.setState("noticeText", null);
      panel.setState("loading", true);
      const login = { sourceTargetId };
      panel.setState("login", login);
      try {
        const status = current.privateTargetId
          ? current
          : await requestBrowserOperatorControl(client, "claimLogin", sourceTargetId);
        if (panel.login !== login || operations.captureClient() !== client) {
          if (status.byYou) {
            await requestBrowserOperatorControl(client, "release");
          }
          return;
        }
        await showLoginPage(sourceTargetId, status);
        control.watch();
      } catch (error) {
        if (panel.login === login) {
          panel.endLoginView();
          panel.reportError(error);
        }
      }
    },

    endLoginView(): void {
      const login = panel.login;
      if (!login) {
        return;
      }
      input.resetCaptureState();
      invalidateViewOperations();
      panel.setState("view", null);
      panel.setState("login", null);
      panel.setState("controlling", false);
      panel.setState("activeTargetId", login.sourceTargetId);
      panel.setState("loading", false);
      panel.setState("urlDraft", "");
      void panel.refreshAll();
    },

    async updateLogin(action: BrowserLoginAction): Promise<void> {
      const login = panel.login;
      if (!login?.privateTargetId || login.pendingAction) {
        return;
      }
      const targetId = login.privateTargetId;
      const pending = { ...login, pendingAction: action };
      panel.setState("login", pending);
      try {
        await panel.runAction(async (client) => {
          const status = await requestBrowserOperatorControl(client, action, targetId);
          if (panel.login !== pending || operations.captureClient() !== client) {
            return;
          }
          if (action === "finishLogin" || action === "resumeLogin") {
            await showLoginPage(login.sourceTargetId, status);
            return;
          }
          panel.endLoginView();
          panel.setState(
            "noticeText",
            t(action === "release" ? "browser.signInCancelled" : "browser.signInHandedBack"),
          );
        }, false);
      } finally {
        if (panel.login === pending) {
          panel.setState("login", login);
        }
      }
    },

    toggleControl(): void {
      const take = !panel.controlling;
      panel.setState("noticeText", null);
      void panel.runAction(async (client) => {
        const status = await requestBrowserOperatorControl(client, take ? "take" : "release");
        panel.setState("controlling", status.byYou);
        if (status.byYou) {
          control.watch();
        }
      }, false);
    },

    /** Real page reload: re-navigate to the current URL, then re-capture. A bare
     * screenshot refresh would leave the remote document untouched. */
    reloadPage(): void {
      if (native.activeTab) {
        panel.exitCaptureModes();
        void native.send({
          type: native.activeTab.loading ? "stop" : "reload",
          tabId: native.activeTab.id,
        });
        return;
      }
      if (panel.unavailableTabText) {
        void panel.refreshAll();
        return;
      }
      const url = panel.view?.metrics?.url || panel.view?.url || panel.urlDraft;
      // Chrome pages open only in a new tab, so reload repaints them instead of navigating.
      const normalized = normalizeChromePageUrlDraft(url) ? null : normalizeBrowserUrlDraft(url);
      if (panel.activeTargetId) {
        void (normalized
          ? panel.openUrl(normalized, { newTab: false })
          : panel.refreshView(panel.activeTargetId));
      }
    },

    goHistory(delta: -1 | 1): void {
      if (native.activeTab) {
        panel.exitCaptureModes();
        void native.send({
          type: delta === -1 ? "back" : "forward",
          tabId: native.activeTab.id,
        });
        return;
      }
      const targetId = panel.activeTargetId;
      if (!targetId || !panel.view) {
        return;
      }
      panel.selectMenu?.dismiss();
      void panel.runAction((client) => goBrowserHistory(client, { targetId, delta }));
    },

    /**
     * Opens the draft, or `address` when the toolbar's "Go to" option is picked.
     * Returns false when the draft can be neither opened nor searched, so the toolbar can say so.
     */
    commitUrlDraft(address?: string): boolean {
      if (!panel.urlDraft.trim()) {
        return true;
      }
      // The search resolver rejects chrome:, so a typed Chrome page is checked first.
      const chromePage = address === undefined ? normalizeChromePageUrlDraft(panel.urlDraft) : null;
      const url = address ?? chromePage ?? resolveBrowserAddressInput(panel.urlDraft);
      if (!url) {
        return false;
      }
      // Chrome pages always get their own tab, so a tab the agent uses never turns into one.
      void panel.openUrl(url, {
        newTab: chromePage !== null || panel.pendingNewTab || panel.tabs.length === 0,
      });
      return true;
    },

    beginNewTab(): void {
      if (host.fixedTab) {
        return;
      }
      if (hasNativeBrowserBridge()) {
        void native.beginNewTab();
        return;
      }
      panel.setState("pendingNewTab", true);
      panel.setState("urlDraft", "");
      const epoch = operations.epoch;
      void host.updateComplete.then(() => {
        if (operations.isLive(epoch)) {
          panel.addressInput?.focus();
        }
      });
    },

    syncUrlDraft(url: string): void {
      if (!panel.urlDraftEditing) {
        panel.setState("urlDraft", url);
      }
    },

    openExternal(): void {
      const url =
        native.activeTab?.url || panel.view?.metrics?.url || panel.view?.url || panel.urlDraft;
      if (url && !(native.activeTab && postNativeExternalLink(url))) {
        openExternalUrlSafe(url);
      }
    },

    exitCaptureModes(): void {
      native.cancelCapture();
      if (native.activeTab) {
        panel.setState("view", null);
      }
      operations.invalidateInspection();
      input.resetCaptureState();
      panel.setState("mode", "interact");
      panel.setState("strokes", []);
      panel.setState("inspected", null);
      panel.setState("inspectPointer", null);
      stream.flushPendingFrame();
    },

    setMode(mode: BrowserPanelMode): void {
      if (panel.mode === mode) {
        panel.exitCaptureModes();
        return;
      }
      panel.exitCaptureModes();
      if (native.activeTab && mode !== "interact") {
        void native.capture(mode);
        return;
      }
      panel.setState("mode", mode);
      panel.setState("noticeText", null);
      if (mode === "inspect" && panel.evaluateUnavailable) {
        panel.setState("errorText", t("browser.inspectUnavailable"));
        panel.setState("mode", "interact");
      }
    },

    handleOverlayPointerMove(event: PointerEvent): void {
      if (native.activeTab && panel.mode === "inspect") {
        native.inspect(event);
      } else {
        input.handleOverlayPointerMove(event);
      }
    },
  };
  const control = createBrowserPanelControl(panel);
  const download = createBrowserPanelDownload(panel, notify);
  const input = new BrowserPanelInputOwner(panel);
  const stream = new BrowserPanelStream(panel);
  const native = createBrowserPanelNative(panel);
  const viewport = new BrowserPanelViewportOwner(panel);
  const snapshots = createBrowserPanelSnapshot(panel);

  async function showLoginPage(sourceTargetId: string, status: BrowserOperatorControl) {
    const { privateTargetId, reviewingLogin } = status;
    if (!status.byYou || !privateTargetId) {
      throw new UserFacingError(t("browser.privateWindowUnavailable"));
    }
    if (panel.login?.privateTargetId) {
      invalidateViewOperations();
      panel.exitCaptureModes();
      panel.setState("view", null);
    }
    panel.setState("controlling", true);
    panel.setState("login", { sourceTargetId, privateTargetId, reviewingLogin });
    panel.setState("activeTargetId", privateTargetId);
    await panel.refreshView(privateTargetId);
  }

  function invalidateViewOperations(): void {
    download.cancel();
    stream.close();
    operations.invalidate();
    pendingInput.clear();
    viewport.invalidate();
  }
  return panel;
}

export type BrowserPanel = ReturnType<typeof createBrowserPanel>;
