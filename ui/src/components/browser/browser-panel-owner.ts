import type { GatewayBrowserClient, GatewayEventFrame } from "../../api/gateway.ts";
import { hasNativeBrowserBridge } from "../../app/native-browser-bridge.ts";
import { postNativeExternalLink } from "../../app/native-link-routing.ts";
import { t } from "../../i18n/index.ts";
import { registerBrowserEnglish } from "../../i18n/locales/en-browser.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { resolveGatewayReadRetryDelayMs } from "../../lib/gateway-availability.ts";
import { openExternalUrlSafe } from "../../lib/open-external-url.ts";
import { createPageRequestDelay } from "../../lib/page-request.ts";
import { showConfirmDialog } from "../confirm-dialog.ts";
import type { BrowserLogin, BrowserRequestClient } from "./browser-client.ts";
import {
  BrowserTextInsertionError,
  closeBrowserTab,
  finishBrowserLogin,
  focusBrowserTab,
  goBrowserHistory,
  hasBrowserErrorCode,
  isBrowserEvaluateDisabledError,
  isBrowserNavigationBlockedError,
  muteBrowserTab,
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
import { browserRouteKey, browserTabKey, type BrowserRoute } from "./browser-target.ts";
import {
  normalizeBrowserUrlDraft,
  normalizeChromePageUrlDraft,
  resolveBrowserAddressInput,
} from "./browser-url.ts";

registerBrowserEnglish();

export type { BrowserPanelHost } from "./browser-panel-operation-ownership.ts";

export function createBrowserPanel(host: BrowserPanelHost, notify: () => void) {
  let activeClient: GatewayBrowserClient | null = null;
  let errorFromAction = false;
  const pendingCloses = new Set<Promise<void>>();
  const operations = createBrowserPanelOperations(host);
  let pendingTab: { isCurrent: () => boolean; url: string } | null = null;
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
    handleGatewayEvent: ({ event, payload }: GatewayEventFrame): void => {
      if (
        (event === "plugin.browser.login_requested" ||
          event === "plugin.browser.login_view_changed") &&
        payload === host.sessionKey
      ) {
        panel.setState("noticeText", null);
        panel.checkLogin(true);
        void panel.refreshAll();
      }
      if (event === "plugin.browser.login_ended" && typeof payload === "string") {
        control.loginEnded(payload);
        if (panel.tabs.some((tab) => tab.urlUnavailableReason === "private")) {
          void panel.refreshAll();
        }
      }
    },

    suspendView(): void {
      pendingCloses.clear();
      control.invalidateProbe();
      panel.setState("login", null);
      native.cancelCapture();
      native.presentation.hide();
      input.resetCaptureState();
      invalidateViewOperations();
      if (panel.view?.dataUrl.startsWith("blob:")) {
        panel.setState("view", null);
      }
      panel.setState("loading", false);
    },

    setState<Key extends keyof BrowserPanelState>(key: Key, value: BrowserPanelState[Key]): void {
      if (key === "running" && value !== null && panel.tabCheckFailed) {
        panel.setState("errorText", null);
      }
      if (key === "errorText") {
        if (value === null || panel.tabCheckFailed) {
          panel.errorRetry = null;
        }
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
      if (reason === "private") {
        return t("browser.privateView");
      }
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
      pendingCloses.clear();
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
      panel.setState("evaluateUnavailable", false);
      panel.setState("screenshotUnavailable", false);
      control.reset();
    },

    reportError(error: unknown, retry: (() => Promise<unknown>) | null = null): void {
      const errorText =
        error instanceof BrowserTextInsertionError
          ? error.message
          : t("browser.errors.requestFailed", {
              error: isBrowserNavigationBlockedError(error)
                ? t("browser.navigationBlocked")
                : formatUiError(error),
            });
      panel.setState("errorRetry", retry);
      panel.setState("errorText", errorText);
    },

    get tabCheckFailed(): boolean {
      return panel.errorRetry === panel.refreshAll;
    },

    async retryEmptyError(): Promise<void> {
      if (!panel.errorText || !host.available || !host.isConnected || !host.browserPanelIsOpen()) {
        return;
      }
      errorFromAction = false;
      if (panel.errorRetry) {
        await panel.errorRetry();
      } else if (panel.running === false && !host.fixedTab) {
        await panel.startBrowserNow();
      } else {
        await panel.refreshAll();
      }
    },

    refreshAll: async (afterClose?: BrowserRequestClient): Promise<void> => {
      native.presentation.update();
      const client = operations.captureClient();
      if (!client || (afterClose && afterClose !== client)) {
        return;
      }
      let invocation = operations.beginSnapshot(client);
      const current = () => invocation.isCurrent() && !operations.isSupersededSnapshot(invocation);
      const duringClose = !afterClose && pendingCloses.size > 0;
      const retryingTabs = panel.tabCheckFailed;
      if (!errorFromAction) {
        panel.setState("errorText", null);
      }
      if (!native.activeTab && !stream.ownsView(panel.activeTargetId)) {
        panel.setState("loading", true);
      }
      try {
        let snapshot: Awaited<ReturnType<typeof snapshots.listTabs>> | null;
        for (let attempt = 0; ; attempt++) {
          let failure: unknown;
          try {
            snapshot = await snapshots.listTabs(client);
          } catch (error) {
            if (!afterClose && !retryingTabs) {
              throw error;
            }
            failure = error;
            snapshot = null;
          }
          if (!afterClose || snapshot?.running || attempt === 2 || !current()) {
            break;
          }
          await createPageRequestDelay(resolveGatewayReadRetryDelayMs(failure, attempt)).ready;
          if (!current()) {
            return;
          }
          invocation = operations.beginSnapshot(client);
        }
        if (!snapshot) {
          if (current() && !errorFromAction) {
            panel.setState("running", null);
            panel.setState("errorText", t("browser.errors.tabListFailed"));
            panel.setState("errorRetry", panel.refreshAll);
          }
          return;
        }
        if (duringClose && !snapshot.running) {
          return;
        }
        const selected = snapshot.tabs.find(
          (tab) => tab.id === panel.activeTargetId || tab.targetId === panel.activeTargetId,
        );
        const active =
          selected ?? snapshot.tabs.find((tab) => !tab.urlUnavailableReason) ?? snapshot.tabs[0];
        if (!operations.acceptSnapshot(invocation, panel.activeTargetId, active?.id ?? null)) {
          return;
        }
        if (!errorFromAction) {
          panel.setState("errorText", null);
        }
        panel.setState("running", snapshot.running);
        panel.setState("canAutoResizeViewport", snapshot.canAutoResizeViewport);
        if (active || snapshot.loginPending || panel.login) {
          control.probe(
            client,
            snapshot.loginPending ? "login" : panel.login ? "refresh" : "cached",
          );
        }
        panel.setState(
          "tabs",
          native.mergeRemoteTabs(operations.retainTabSnapshot(client, snapshot.tabs)),
        );
        if (native.activeTab) {
          return;
        }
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
        if (current() && !errorFromAction && !duringClose && pendingCloses.size === 0) {
          panel.reportError(error);
          panel.checkLogin();
        }
      } finally {
        if (invocation.isCurrent() && !native.activeTab) {
          panel.setState("loading", false);
        }
      }
    },

    refreshView: (targetId: string, epoch = operations.epoch) => snapshots.capture(targetId, epoch),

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
        if (!passive || !panel.tabCheckFailed) {
          panel.reportError(error);
          errorFromAction = !passive;
        }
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
      const openingNewTab = options.newTab || !panel.activeTargetId;
      const invocation = operations.beginMutation(client);
      panel.setState("loading", true);
      panel.setState("errorText", null);
      panel.setState("pendingNewTab", false);
      let previousNavigationQueued = false;
      let destinationUrl = url;
      let shouldNavigate = !openingNewTab;
      try {
        if (openingNewTab) {
          const opening = { isCurrent: () => invocation.isCurrent(), url };
          pendingTab = opening;
          const tab = await openBrowserTab(client, url).finally(() => {
            if (pendingTab === opening) {
              pendingTab = null;
            }
          });
          if (opening.url !== url) {
            if (!tab) {
              throw new Error(t("browser.tabUnavailable"));
            }
            destinationUrl = opening.url;
            shouldNavigate = true;
          }
          if (!invocation.isCurrent()) {
            if (shouldNavigate && tab) {
              await operations.queueNavigation(client, tab.id, async () => {
                await navigateBrowser(client, { url: destinationUrl, targetId: tab.id });
                operations.markNavigationCommitted(client, tab.id);
              });
            }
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
        }
        if (shouldNavigate && panel.activeTargetId) {
          invalidateViewOperations();
          invocation.epoch = operations.epoch;
          panel.exitCaptureModes();
          const targetId = panel.activeTargetId;
          previousNavigationQueued = operations.hasPendingNavigation(client, targetId);
          await operations.queueNavigation(client, targetId, async () => {
            if (invocation.isCurrent()) {
              await navigateBrowser(client, { url: destinationUrl, targetId });
              operations.markNavigationCommitted(client, targetId);
            }
          });
          if (!invocation.isCurrent()) {
            return;
          }
          panel.setState("view", null);
        }
        await snapshots.refreshTabs(client, () => invocation.isCurrent());
        if (invocation.isCurrent() && panel.activeTargetId) {
          const targetId = panel.activeTargetId;
          await panel.refreshView(targetId, invocation.epoch);
          if (shouldNavigate && invocation.isCurrent() && panel.view?.targetId === targetId) {
            operations.forgetNavigation(client, targetId);
          }
        }
      } catch (error) {
        if (invocation.isCurrent()) {
          if (previousNavigationQueued && panel.activeTargetId) {
            const targetId = panel.activeTargetId;
            const refreshed = await snapshots.refreshTabs(client, () => invocation.isCurrent());
            const active = panel.tabs.find((tab) => tab.id === targetId);
            if (refreshed !== "failed" && invocation.isCurrent() && active) {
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
        if (openingNewTab && !invocation.isCurrent() && operations.captureClient() === client) {
          await snapshots.refreshTabs(client, () => operations.captureClient() === client);
        }
        if (invocation.isCurrent()) {
          panel.setState("loading", false);
          if (panel.login?.waitingFor === "address") {
            panel.checkLogin();
          }
        }
      }
    },

    async followOpenedTab(
      targetId: string,
      client: BrowserRequestClient,
      current: () => boolean,
    ): Promise<void> {
      if (host.fixedTab || host.dashboardTarget || operations.captureClient() !== client) {
        return;
      }
      await snapshots.refreshTabs(client, () => operations.captureClient() === client);
      const tab = panel.tabs.find((candidate) => candidate.targetId === targetId);
      if (current() && tab) {
        await panel.selectTab(tab.id);
      }
    },

    async selectTab(
      targetId: string,
      route?: BrowserRoute,
      options?: { focusBrowserTab?: boolean },
    ): Promise<void> {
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
          void requestBrowserOperatorControl(controlledClient, "release").catch(() => {});
        }
        operations.resetRoute(route);
        panel.resetBrowserState();
      } else if (targetId === panel.activeTargetId && !route && options?.focusBrowserTab !== true) {
        return;
      } else if (
        options?.focusBrowserTab === false &&
        stream.ownsView(panel.activeTargetId) &&
        panel.tabs.find((tab) => tab.id === targetId || tab.targetId === targetId)?.id ===
          panel.activeTargetId
      ) {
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
        let missing = false;
        if (route) {
          const refreshed = await snapshots.refreshTabs(actionClient, () =>
            operations.isLive(epoch, actionClient),
          );
          if (!operations.isLive(epoch, actionClient)) {
            return;
          }
          const selected = panel.tabs.find(
            (tab) => tab.id === targetId || tab.targetId === targetId,
          );
          if (refreshed === "accepted" && !selected && panel.login?.tab.targetId === targetId) {
            const previousTab = panel.tabs.find((tab) => tab.id === previous.targetId);
            panel.setState("activeTargetId", previousTab?.id ?? null);
            if (previousTab) {
              await panel.refreshView(previousTab.id, epoch);
            } else {
              panel.setState("loading", false);
            }
            return;
          }
          panel.setState(
            "activeTargetId",
            panel.running === false ? null : (selected?.id ?? targetId),
          );
          missing = refreshed === "accepted" && !selected;
        }
        const selectedTargetId = panel.activeTargetId;
        if (!selectedTargetId) {
          return;
        }
        control.probe(actionClient);
        if (missing) {
          throw new Error(t("browser.tabUnavailable"));
        }
        if (route && panel.clearUnavailableView()) {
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

    refreshTabAudio(client: BrowserRequestClient): void {
      void snapshots.refreshTabs(client, () => operations.captureClient() === client);
    },

    muteTab: async (targetId: string, muted: boolean): Promise<void> => {
      await panel.runAction(async (client) => {
        const audio = await muteBrowserTab(client, targetId, muted);
        if (operations.captureClient() === client) {
          if (!audio) {
            panel.setState("errorText", t("browser.errors.audioFailed"));
            panel.refreshTabAudio(client);
            return;
          }
          if (panel.tabs.some((tab) => tab.id === panel.activeTargetId)) {
            operations.invalidateSnapshots();
          }
          panel.setState(
            "tabs",
            panel.tabs.map((tab) => (tab.targetId === targetId ? { ...tab, ...audio } : tab)),
          );
        }
      }, false);
    },

    async closeTab(targetId: string): Promise<boolean | "verified"> {
      if (host.fixedTab) {
        return false;
      }
      if (native.tabs.some((tab) => tab.id === targetId)) {
        return (await native.send({ type: "close", tabId: targetId })) && pendingCloses.size === 0;
      }
      let outcome: boolean | "verified" = false;
      await panel.runAction(async (client) => {
        const closing = panel.tabs.find((tab) => tab.id === targetId)?.targetId ?? targetId;
        const close = closeBrowserTab(client, targetId);
        pendingCloses.add(close);
        const current = () =>
          pendingCloses.has(close) && operations.isLive(operations.epoch, client);
        try {
          await close;
          outcome = current();
        } catch {
          if (current()) {
            operations.invalidateSnapshots();
            await panel.refreshAll(client);
            if (current() && panel.running && !panel.tabs.some((tab) => tab.id === targetId)) {
              outcome = "verified";
            }
          }
          return;
        } finally {
          pendingCloses.delete(close);
        }
        if (!outcome) {
          return;
        }
        if (panel.login?.tab.targetId === closing) {
          panel.setState("login", null);
          panel.checkLogin();
        }
        operations.forgetNavigation(client, targetId);
        operations.invalidateSnapshots();
        if (panel.activeTargetId === targetId) {
          invalidateViewOperations();
          panel.setState("view", null);
        }
        const epoch = operations.epoch;
        panel.setState(
          "tabs",
          panel.tabs.filter((tab) => tab.id !== targetId),
        );
        if (pendingCloses.size > 0) {
          await panel.refreshAll(client);
          return;
        }
        const snapshot = await snapshots.refreshTabs(client, () =>
          operations.isLive(epoch, client),
        );
        if (!operations.isLive(epoch, client) || snapshot === "rejected") {
          return;
        }
        const active = panel.activeTargetId;
        const selected = panel.tabs.some((tab) => tab.id === active || tab.targetId === active);
        if (active !== targetId && selected) {
          if (!operations.hasPendingCapture) {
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
      return pendingCloses.size === 0 && outcome;
    },

    checkLogin(reopen = false): void {
      const client = operations.captureClient();
      if (client && host.sessionKey && !host.dashboardTarget) {
        if (reopen) {
          control.invalidateProbe();
        }
        control.probe(client, panel.running === false ? "login" : "refresh");
      }
    },

    async showLogin(request?: BrowserLogin, reveal = false): Promise<void> {
      const login =
        request && host.fixedTab && browserTabKey(host.fixedTab) !== browserTabKey(request.tab)
          ? undefined
          : request;
      const waitingFor = panel.login?.waitingFor;
      const resume =
        !panel.login?.sending &&
        (reveal ||
          (waitingFor === "release" && !panel.controlling) ||
          (waitingFor === "address" && !panel.urlDraftEditing));
      if ((!resume && panel.login?.id === login?.id) || !host.sessionKey || host.dashboardTarget) {
        return;
      }
      if (login) {
        if (panel.mode !== "interact") {
          panel.exitCaptureModes();
        }
        const listed = () => panel.tabs.find((tab) => tab.targetId === login.tab.targetId);
        const holdingDefault = !operations.route && panel.controlling;
        if (holdingDefault && !listed()) {
          const client = operations.captureClient();
          if (!client) {
            return;
          }
          const epoch = operations.epoch;
          panel.setState("login", login);
          const live = () => panel.login === login && operations.isLive(epoch, client);
          const outcome = await snapshots.refreshTabs(client, live);
          if (!live()) {
            return;
          }
          if (outcome !== "accepted") {
            panel.setState("login", null);
            control.invalidateProbe();
            return;
          }
        }
        const current = holdingDefault ? listed() : undefined;
        if (
          panel.controlling &&
          !current &&
          browserRouteKey(operations.route) !== browserRouteKey(login.tab)
        ) {
          panel.setState("login", { ...login, waitingFor: "release" });
          return;
        }
        if (panel.urlDraftEditing) {
          panel.setState("login", { ...login, waitingFor: "address" });
          return;
        }
        panel.setState("pendingNewTab", false);
        void panel.selectTab(current?.id ?? login.tab.targetId, current ? undefined : login.tab, {
          focusBrowserTab: false,
        });
      }
      panel.setState("login", login ?? null);
    },

    get loginTab(): BrowserPanelState["tabs"][number] | undefined {
      const targetId = panel.login?.tab.targetId;
      return targetId ? panel.tabs.find((entry) => entry.targetId === targetId) : undefined;
    },

    get loginUnavailable(): boolean {
      const tab = panel.loginTab;
      return Boolean(panel.login && !panel.login.waitingFor && (!tab || tab.urlUnavailableReason));
    },

    async finishLogin(cancel: boolean): Promise<void> {
      const login = panel.login;
      const client = operations.captureClient();
      if (!client || !login || login.sending || (!cancel && panel.controlling)) {
        return;
      }
      if (cancel && panel.loginUnavailable) {
        const current = () => panel.login === login && operations.captureClient() === client;
        const confirmed = await showConfirmDialog({
          title: t("browser.cancelSignInTitle"),
          message: t("browser.cancelSignInMessage"),
          cancelLabel: t("browser.keepSigningIn"),
          confirmLabel: t("browser.cancelSignIn"),
          canConfirm: current,
        });
        if (!confirmed || !current()) {
          return;
        }
      }
      const epoch = operations.epoch;
      const sending = { ...login, sending: true };
      panel.setState("login", sending);
      panel.setState("errorText", null);
      try {
        await finishBrowserLogin(client, login.id, cancel);
        if (panel.login === sending || (!panel.login && operations.isLive(epoch, client))) {
          panel.setState("login", null);
          panel.setState(
            "noticeText",
            t(cancel ? "browser.loginCancelled" : "browser.loginReturned"),
          );
        }
      } catch (error) {
        if (panel.login === sending) {
          if (hasBrowserErrorCode(error, "USER_HAS_CONTROL")) {
            panel.setState("login", { ...login, releaseElsewhere: true });
            return;
          }
          panel.setState("login", login);
          panel.setState("errorText", t("browser.loginNotifyFailed"));
          errorFromAction = true;
          panel.checkLogin();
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
        } else if (panel.login?.waitingFor === "release") {
          panel.checkLogin();
        }
      }, false);
    },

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

    commitUrlDraft(address?: string): boolean {
      if (!panel.urlDraft.trim()) {
        return true;
      }
      const chromePage = address === undefined ? normalizeChromePageUrlDraft(panel.urlDraft) : null;
      const url = address ?? chromePage ?? resolveBrowserAddressInput(panel.urlDraft);
      if (!url) {
        return false;
      }
      if (chromePage === null && pendingTab?.isCurrent()) {
        pendingTab.url = url;
        return true;
      }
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
      if (panel.activeTargetId) {
        void panel.openUrl("about:blank", { newTab: true });
      } else {
        panel.setState("pendingNewTab", true);
      }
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
