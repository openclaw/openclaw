import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  ControlUiLinkReaderDocument,
  ControlUiLinkReaderDetailParams,
} from "../../../src/shared/control-ui-link-reader.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import { t } from "../i18n/index.ts";
import { registerLinkReaderEnglish } from "../i18n/locales/en-link-reader.ts";
import { showToast } from "../lib/toast.ts";
import { createDockLayout } from "./dock-layout.ts";
import { linkReaderErrorMessage } from "./link-reader-error.ts";
import { LinkReaderImages } from "./link-reader-images.ts";
import {
  createLinkReaderPanelLifecycle,
  type LinkReaderPanelProps,
  type LinkReaderPanelElements,
} from "./link-reader-panel-lifecycle.ts";
import {
  readerHostedTabs,
  type LinkReaderPanelState,
  linkReaderPanelLayout,
  tabTarget,
  tabLabel,
  type ReaderTab,
  type ReaderSection,
  createReaderReadyView,
  readerTabMetadata,
} from "./link-reader-panel-view.ts";
import {
  LINK_READER_METADATA_UPDATED_EVENT,
  linkReaderResponseMatchesTarget,
} from "./link-reader-response.ts";
import {
  resolveLinkReaderTarget,
  linkReaderTargetKey as targetKey,
  type LinkReaderTarget,
} from "./link-reader-target.ts";
import { PANEL_HOSTED_TABS_CHANGE_EVENT } from "./panel-hosted-tabs.ts";
import { gitHubFallbacks, type GitHubFallback } from "./panel-toggle-contract.ts";

registerLinkReaderEnglish();

export const LINK_READER_TAB_LIMIT = 10;

export function createLinkReaderPanel(
  host: HTMLElement & LinkReaderPanelProps,
  scheduleAfterRender: (callback: () => void) => void,
  elements: (activeId: string | null) => LinkReaderPanelElements,
  notify: () => void,
) {
  const props = host;
  const lifecycle = createLinkReaderPanelLifecycle(props, scheduleAfterRender, afterRender, notify);
  const publish = lifecycle.publish;
  let hostedSignature = "";

  const state: LinkReaderPanelState = {
    urlDraft: "",
    invalidUrl: false,
    tabLimitUrl: null,
    tabs: [],
    activeId: null,
  };
  let refreshRequested = false;
  let retryTrigger: HTMLButtonElement | undefined;
  let nextTabId = 0;
  let requestAbort: AbortController | null = null;
  let recoveryScope: string | undefined;
  let returnFocus: HTMLElement | null = null;
  let fallback: (GitHubFallback & { previousId: string | null; temporary: boolean }) | undefined;
  let entryTrigger: HTMLElement | undefined;
  let scrollContent = false;
  let focusAddress = false;
  const dockLayout = createDockLayout({
    notify: publish,
    isEmbedded: () => props.embedded,
    layout: linkReaderPanelLayout,
    reservationPrefix: "link-reader",
    isAvailable: () => state.tabs.length > 0 && !props.suppressed && !props.embedded,
    isFullscreen: () => props.embedded,
  });

  function activeTab(): ReaderTab | undefined {
    return state.tabs.find((tab) => tab.id === state.activeId);
  }
  function currentTarget(): LinkReaderTarget | null {
    return tabTarget(activeTab());
  }

  function publishMetadata(tabs = state.tabs): void {
    if (lifecycle.active() && host.isConnected && props.available) {
      for (const detail of readerTabMetadata(props, tabs)) {
        window.dispatchEvent(new CustomEvent(LINK_READER_METADATA_UPDATED_EVENT, { detail }));
      }
    }
  }

  function panelPresented(): boolean {
    return !props.suppressed && (props.embedded ? props.presented : dockLayout.open);
  }

  function dispose(): void {
    lifecycle.dispose();
    resetTabViews();
    state.tabs = [];
    state.activeId = null;
    returnFocus = null;
    dockLayout.dispose();
  }
  function sync(previous?: LinkReaderPanelProps): void {
    const changed = {
      has: (key: keyof LinkReaderPanelProps) => !previous || previous[key] !== props[key],
      get: <K extends keyof LinkReaderPanelProps>(key: K): LinkReaderPanelProps[K] | undefined =>
        previous?.[key],
    };
    // SAFETY: lifecycle publication supplies the complete, explicitly keyed input snapshot.
    if (!previous || (Object.keys(previous) as (keyof LinkReaderPanelProps)[]).some(changed.has)) {
      publish();
    }
    if (changed.has("sessionKey") && changed.get("sessionKey") !== undefined) {
      resetTabViews();
      state.tabs = [];
      state.activeId = null;
      state.urlDraft = "";
      state.invalidUrl = false;
      state.tabLimitUrl = null;
      returnFocus = null;
      focusAddress = false;
      scrollContent = false;
    }
    if (props.embedded && !props.presented) {
      abortRequest();
      if (props.mobile) {
        returnFocus = null;
      }
    }
    const previousReaders = changed.get("readers");
    const readersChanged =
      changed.has("readers") &&
      (!previousReaders ||
        previousReaders.length !== props.readers.length ||
        previousReaders.some((reader, index) => reader !== props.readers[index]));
    const identityChanged =
      changed.has("client") ||
      changed.has("agentId") ||
      recoveryScope !== props.client?.recoveryScope;
    const recoveryRetired = props.client?.offlineRecoveryRetired;
    recoveryScope = props.client?.recoveryScope;
    if (identityChanged || recoveryRetired) {
      resetTabViews();
    }
    if (changed.has("available") && !props.available) {
      abortRequest(true);
      for (const tab of state.tabs) {
        tab.reloadPending = Boolean(tabTarget(tab));
      }
    }
    if (readersChanged && (props.available || recoveryRetired)) {
      abortRequest();
      const previousTarget = currentTarget();
      state.tabs = state.tabs.flatMap((tab) => {
        const current = tabTarget(tab);
        if (!current) {
          return props.readers.length > 0 ? [tab] : [];
        }
        tab.target = resolveLinkReaderTarget(current.href, props.readers);
        if (tab.target?.reader !== current.reader) {
          setTabView(tab, { status: "idle" });
        }
        if (!tab.target) {
          return [];
        }
        tab.reloadPending = true;
        return [tab];
      });
      if (!state.tabs.some((tab) => tab.id === state.activeId)) {
        state.activeId = state.tabs[0]?.id ?? null;
      }
      if (currentTarget()?.href !== previousTarget?.href) {
        state.urlDraft = currentTarget()?.href ?? "";
      }
      if (state.tabs.length === 0 && previousReaders?.length) {
        closePanel();
      }
    }
    if (changed.has("suppressed")) {
      abortRequest();
    }
    if (!props.embedded) {
      dockLayout.setSuppressed(props.suppressed);
      dockLayout.restoreOpenState();
    }
    dockLayout.syncReservation();
    if (
      props.embedded &&
      panelPresented() &&
      state.tabs.length === 0 &&
      props.available &&
      props.readers.length > 0 &&
      (["embedded", "presented", "sessionKey", "available"] as const).some((key) =>
        changed.has(key),
      )
    ) {
      createTab();
      focusAddress = false;
    }
    resume();
  }
  function resume(): void {
    const active = activeTab();
    if (
      lifecycle.active() &&
      host.isConnected &&
      panelPresented() &&
      props.available &&
      active &&
      (active.view.status === "idle" || active.reloadPending || refreshRequested)
    ) {
      void loadDetail();
    }
    if (
      lifecycle.active() &&
      host.isConnected &&
      panelPresented() &&
      active?.view.status === "ready" &&
      !active.view.refreshing
    ) {
      for (const section of ["checks", "discussion"] as const) {
        if (active.view.sections[section] === "idle") {
          void loadDetail(section);
        }
      }
    }
  }
  function afterRender(previous: LinkReaderPanelProps | undefined): void {
    sync(previous);
    const { address, content } = elements(state.activeId);
    const signature = JSON.stringify([
      state.activeId,
      props.available,
      props.readers.length,
      state.tabs.map((tab) => [
        tab.id,
        tabLabel(tab),
        tabTarget(tab)?.href,
        tabTarget(tab)?.reader.icon,
        tab.view.status,
      ]),
    ]);
    if (signature !== hostedSignature) {
      hostedSignature = signature;
      host.dispatchEvent(
        new Event(PANEL_HOSTED_TABS_CHANGE_EVENT, { bubbles: true, composed: true }),
      );
    }
    if (!panelPresented()) {
      return;
    }
    if (entryTrigger && content) {
      const trigger = entryTrigger;
      entryTrigger = undefined;
      if (trigger === host.ownerDocument.activeElement) {
        content.focus({ preventScroll: true });
      }
    }
    if (focusAddress) {
      focusAddress = false;
      address?.focus();
    }
    if (scrollContent && content && activeTab()?.view.status === "ready") {
      scrollContent = false;
      content.scrollTop = 0;
      const target = currentTarget();
      const hash = target ? new URL(target.href).hash.slice(1) : "";
      const anchor = [...content.querySelectorAll<HTMLElement>("[id]")].find(
        (node) => node.id === hash,
      );
      anchor?.scrollIntoView?.({ block: "start" });
    }
  }
  function abortRequest(reconnecting = false): void {
    if (!reconnecting) {
      fallback?.doc?.defaultView?.close();
      fallback = undefined;
    }
    const active = activeTab();
    if (active?.view.status === "ready" && active.view.refreshing) {
      active.reloadPending = true;
    }
    requestAbort?.abort();
    requestAbort = null;
    entryTrigger = undefined;
    retryTrigger = undefined;
    if (active?.view.status === "error") {
      delete active.view.retrying;
    }
    if (active?.view.status === "loading") {
      active.view = { status: "idle" };
    }
    if (active?.view.status === "ready") {
      active.view.refreshing = false;
      for (const section of ["checks", "files", "discussion"] as const) {
        if (active.view.sections[section] === "loading") {
          active.view.sections[section] = "idle";
        }
      }
    }
    refreshRequested = false;
  }
  function setTabView(tab: ReaderTab, view: ReaderTab["view"]): void {
    if (tab.view.status === "ready") {
      tab.view.images?.dispose();
    }
    tab.view = view;
  }
  function resetTabViews(): void {
    abortRequest();
    for (const tab of state.tabs) {
      setTabView(tab, { status: "idle" });
      tab.reloadPending = false;
    }
  }
  function selectHostedTab(id: string): void {
    if (id === state.activeId || !state.tabs.some((tab) => tab.id === id)) {
      return;
    }
    abortRequest();
    state.activeId = id;
    state.urlDraft = currentTarget()?.href ?? "";
    state.invalidUrl = false;
    state.tabLimitUrl = null;
    scrollContent = false;
    publish();
  }
  function createTab(target?: LinkReaderTarget): void {
    if (state.tabs.length >= LINK_READER_TAB_LIMIT) {
      state.tabLimitUrl = target?.href ?? null;
      publish();
      return;
    }
    abortRequest();
    const tab: ReaderTab = {
      id: "link-reader-tab-" + ++nextTabId,
      target: target ?? null,
      view: { status: "idle" },
      reloadPending: false,
    };
    state.tabs.push(tab);
    state.activeId = tab.id;
    state.urlDraft = target?.href ?? "";
    state.invalidUrl = false;
    state.tabLimitUrl = null;
    focusAddress = !target;
    scrollContent = Boolean(target);
    if (!props.embedded) {
      dockLayout.setOpen(true);
    } else {
      publish();
    }
  }
  function closeTab(id: string, reason?: "external", previousId?: string | null): void {
    const index = state.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) {
      return;
    }
    const active = id === state.activeId;
    if (active) {
      abortRequest();
    }
    setTabView(state.tabs[index]!, { status: "idle" });
    state.tabs.splice(index, 1);
    state.tabLimitUrl = null;
    if (state.tabs.length === 0) {
      state.activeId = null;
      closePanel(reason);
      return;
    }
    if (active) {
      state.activeId = null;
      const adjacent =
        state.tabs.find((item) => item.id === previousId) ??
        state.tabs[Math.min(index, state.tabs.length - 1)];
      if (adjacent) {
        selectHostedTab(adjacent.id);
      }
    }
    publish();
  }
  function navigate(target: LinkReaderTarget): void {
    const tab = activeTab();
    if (!tab) {
      createTab(target);
      return;
    }
    const previous = tabTarget(tab);
    if (previous?.href !== target.href) {
      abortRequest();
      tab.target = target;
      if (!previous || targetKey(previous) !== targetKey(target)) {
        setTabView(tab, { status: "idle" });
      }
    }
    state.urlDraft = target.href;
    state.invalidUrl = false;
    focusAddress = false;
    scrollContent = true;
    publish();
  }
  const handleToggleRequest = (event: Event): void => {
    const payload: unknown = event instanceof CustomEvent ? event.detail : undefined;
    const detail = isRecord(payload) ? payload : null;
    if (detail?.open === false) {
      closePanel();
      return;
    }
    const target =
      typeof detail?.url === "string" ? resolveLinkReaderTarget(detail.url, props.readers) : null;
    if (
      !lifecycle.active() ||
      !host.isConnected ||
      !props.available ||
      !props.client ||
      props.suppressed ||
      (props.embedded && !props.presented) ||
      !props.readers.length ||
      (detail?.url !== undefined && !target)
    ) {
      return;
    }
    event.preventDefault();
    if (!panelPresented() || (props.embedded && !returnFocus)) {
      const active = document.activeElement;
      returnFocus =
        detail?.trigger instanceof HTMLElement
          ? detail.trigger
          : active instanceof HTMLElement && active !== host
            ? active
            : null;
    }
    if (!target && detail?.newTab) {
      createTab();
      return;
    }
    if (target) {
      const pending = detail ? gitHubFallbacks.get(detail) : undefined;
      const replaced = pending && fallback;
      const previousId = replaced ? replaced.previousId : state.activeId;
      const temporary = replaced?.temporary ? activeTab() : undefined;
      const existing = state.tabs.find((tab) => {
        const current = tabTarget(tab);
        return current && targetKey(current) === targetKey(target);
      });
      if (existing) {
        selectHostedTab(existing.id);
        if (temporary && temporary !== existing) {
          closeTab(temporary.id);
        }
        navigate(target);
      } else if (temporary || (activeTab() && !currentTarget())) {
        navigate(target);
      } else {
        createTab(target);
      }
      if (pending && detail) {
        gitHubFallbacks.delete(detail);
        window.clearTimeout(pending.timeout);
        const selected = activeTab();
        if (
          selected?.target?.href !== target.href ||
          (selected.view.status === "ready" && !selected.reloadPending)
        ) {
          pending.doc?.defaultView?.close();
        } else {
          const doc = pending.doc;
          if (doc?.defaultView && !doc.defaultView.closed) {
            doc.title = target.reader.label;
            const link = doc.createElement("a");
            link.href = target.href;
            link.rel = "noreferrer";
            link.textContent = target.href;
            doc.body.append(link);
          }
          fallback?.doc?.defaultView?.close();
          fallback = {
            doc,
            previousId,
            temporary: !existing || existing === temporary,
            restore: replaced?.restore ?? pending.restore,
          };
          if (selected.view.status === "error") {
            setTabView(selected, { status: "idle" });
          }
        }
      }
      if (
        props.embedded &&
        (detail?.activation === "touch" || (props.mobile && detail?.activation === "keyboard")) &&
        detail.trigger instanceof HTMLElement
      ) {
        entryTrigger = detail.trigger;
      }
    } else if (!activeTab()) {
      createTab();
    }
    if (!props.embedded) {
      dockLayout.setOpen(true);
    } else {
      publish();
    }
  };
  function closePanel(reason?: "external"): void {
    abortRequest();
    if (!props.embedded) {
      dockLayout.setOpen(false);
    } else {
      if (!reason) {
        props.onClose?.();
      }
      publish();
    }
    scrollContent = false;
    focusAddress = false;
    if (reason !== "external" && returnFocus?.isConnected) {
      returnFocus.focus({ preventScroll: true });
    }
    returnFocus = null;
  }
  function refreshDocument(trigger?: HTMLButtonElement): void {
    const view = activeTab()?.view;
    if (refreshRequested || (view?.status === "error" && view.retrying)) {
      return;
    }
    abortRequest();
    retryTrigger = trigger;
    refreshRequested = true;
    publish();
  }
  function commitUrl(event: Event): void {
    event.preventDefault();
    if (!props.available) {
      return;
    }
    const draft = state.urlDraft.trim();
    const target = resolveLinkReaderTarget(
      /^[a-z][a-z0-9+.-]*:/iu.test(draft) ? draft : "https://" + draft,
      props.readers,
    );
    state.invalidUrl = !target;
    if (target) {
      navigate(target);
    } else {
      publish();
    }
  }
  function requestSection(section: ReaderSection): void {
    const view = activeTab()?.view;
    if (view?.status !== "ready" || view.refreshing || !view.sections[section]) {
      return;
    }
    const refresh = view.sections[section] === "error";
    if (refresh) {
      view.sections[section] = "idle";
    }
    void loadDetail(section, refresh);
  }
  async function loadDetail(section?: ReaderSection, refresh = refreshRequested): Promise<void> {
    const target = currentTarget();
    const tab = activeTab();
    const { client, agentId, sessionKey } = props;
    if (
      !lifecycle.active() ||
      !target ||
      !tab ||
      !client ||
      !props.available ||
      !panelPresented()
    ) {
      return;
    }
    const generation = client.connectionGeneration;
    const requestRecoveryScope = client.recoveryScope;
    const previous = tab.view.status === "ready" ? tab.view : undefined;
    const focusedRetry = retryTrigger;
    retryTrigger = undefined;
    if (section && (!previous || previous.refreshing || previous.sections[section] !== "idle")) {
      return;
    }
    const request = section ? (requestAbort ??= new AbortController()) : new AbortController();
    if (section && previous) {
      previous.sections[section] = "loading";
    } else {
      requestAbort = request;
      tab.reloadPending = false;
      if (previous) {
        previous.refreshing = true;
        previous.message = undefined;
      } else if (tab.view.status === "error") {
        tab.view.retrying = true;
      } else {
        tab.view = { status: "loading" };
      }
    }
    const isCurrent = () =>
      requestAbort === request &&
      !request.signal.aborted &&
      lifecycle.active() &&
      host.isConnected &&
      props.client === client &&
      props.agentId === agentId &&
      props.sessionKey === sessionKey &&
      client.connectionGeneration === generation &&
      client.recoveryScope === requestRecoveryScope &&
      props.available &&
      panelPresented() &&
      activeTab() === tab &&
      currentTarget()?.href === target.href &&
      props.readers.includes(target.reader);
    const requestParams: ControlUiLinkReaderDetailParams = {
      url: target.href,
      ...(target.reader.linkReader.sessionScoped ? { sessionKey } : {}),
      ...(agentId ? { agentId } : {}),
      ...(refresh ? { refresh: true } : {}),
      ...(target.reader.linkReader.progressive ? { section: section ?? "overview" } : {}),
    };
    refreshRequested = false;
    publish();
    try {
      const detail = await client.request<ControlUiLinkReaderDocument>(
        target.reader.linkReader.detailMethod,
        requestParams,
        { signal: request.signal },
      );
      if (isCurrent()) {
        if (!detail || !linkReaderResponseMatchesTarget(target, detail.url)) {
          throw new GatewayRequestError({
            code: "INVALID_REQUEST",
            message: "Link document does not match the requested target",
          });
        }
        if (section && previous) {
          if (detail.revision !== previous.detail.revision) {
            previous.sections[section] = "error";
            previous.message = t("linkReader.revisionChanged");
          } else if (
            (section === "checks" &&
              previous.detail.checks &&
              detail.checks?.truncated &&
              !detail.checks.items.length) ||
            (section === "files" &&
              previous.detail.files?.length &&
              detail.filesTruncated &&
              !detail.files?.length) ||
            (section === "discussion" &&
              previous.detail.comments?.length &&
              detail.commentsTruncated &&
              !detail.comments?.length)
          ) {
            previous.sections[section] = "error";
          } else {
            const fields =
              section === "checks"
                ? { checks: detail.checks }
                : section === "files"
                  ? {
                      files: detail.files,
                      filesTotal: detail.filesTotal,
                      filesTruncated: detail.filesTruncated,
                    }
                  : {
                      comments: detail.comments,
                      commentsTotal: detail.commentsTotal,
                      commentsTruncated: detail.commentsTruncated,
                    };
            previous.detail = { ...previous.detail, ...fields };
            delete previous.sections[section];
          }
          publish();
          return;
        }
        const next = createReaderReadyView(
          detail,
          { client, agentId, sessionKey, generation, recoveryScope: requestRecoveryScope },
          previous,
        );
        const imageMethod = target.reader.linkReader.imageMethod;
        next.images = imageMethod
          ? new LinkReaderImages(
              client,
              imageMethod,
              () =>
                lifecycle.active() &&
                host.isConnected &&
                props.available &&
                props.client === client &&
                props.agentId === agentId &&
                props.sessionKey === sessionKey &&
                client.connectionGeneration === generation &&
                client.recoveryScope === requestRecoveryScope &&
                state.tabs.includes(tab) &&
                props.readers.includes(target.reader) &&
                tab.view === next,
            )
          : undefined;
        if (focusedRetry === host.ownerDocument.activeElement) {
          elements(tab.id).content?.focus({ preventScroll: true });
        }
        fallback?.doc?.defaultView?.close();
        fallback = undefined;
        setTabView(tab, next);
        if (next.sections.files && previous?.detail.files) {
          void loadDetail("files");
        }
        publish();
        publishMetadata([tab]);
      }
    } catch (error) {
      if (isCurrent()) {
        const retryable =
          !(error instanceof GatewayRequestError) ||
          error.retryable ||
          (isRecord(error.details) && error.details.retryable === true);
        if (fallback && !section) {
          const { doc, previousId, restore } = fallback;
          fallback = undefined;
          if (previous && retryable) {
            previous.message = linkReaderErrorMessage(error);
            previous.refreshing = false;
            if (previousId && previousId !== tab.id) {
              selectHostedTab(previousId);
            }
            publish();
          } else {
            closeTab(tab.id, restore ? "external" : undefined, previousId);
          }
          restore?.();
          const link = doc?.links.item(0);
          if (doc?.defaultView && !doc.defaultView.closed && link) {
            link.click();
          } else {
            const action = document.createElement("a");
            action.href = target.href;
            action.target = "_blank";
            action.rel = "noopener noreferrer";
            action.dataset.linkReaderExternal = "";
            action.textContent = t("linkReader.openExternal", { provider: target.reader.label });
            const message = document.createElement("span");
            message.append(t("linkReader.githubOpenBlocked"), " ", action);
            showToast({ severity: "info", message, durationMs: null });
          }
          if (error instanceof GatewayRequestError) {
            const message = error.message;
            const guidance = /reconnect the (?:agent's )?GitHub identity/i.test(message)
              ? t("linkReader.reconnectGitHub")
              : message.includes("gateway.controlUi.github.token")
                ? t("linkReader.checkGitHubToken")
                : /^(GitHub API rate limit exceeded|GitHub access denied|GitHub identity verification is rate limited|GitHub identity changed)\b/.test(
                      message,
                    )
                  ? linkReaderErrorMessage(error)
                  : undefined;
            if (guidance) {
              showToast({
                severity: "info",
                message: guidance,
                durationMs: null,
                dedupeKey: "github-reader-recovery",
              });
            }
          }
          return;
        }
        if (previous && retryable) {
          previous.refreshing = false;
          if (section) {
            previous.sections[section] = "error";
          } else {
            previous.message = linkReaderErrorMessage(error);
          }
        } else {
          abortRequest();
          tab.reloadPending = false;
          setTabView(tab, { status: "error", message: linkReaderErrorMessage(error) });
        }
        publish();
      }
    }
  }
  return {
    state,
    props,
    publishMetadata,
    dockLayout,
    activeTab,
    target: currentTarget,
    hostedTabs: () => readerHostedTabs(state.tabs, host.ownerDocument),
    connect() {
      dockLayout.connect();
      lifecycle.connect();
      publish();
    },
    inputsChanged: publish,
    get updateComplete() {
      return lifecycle.updateComplete;
    },
    dispose,
    selectHostedTab,
    createTab,
    closeTab,
    handleToggleRequest,
    closePanel,
    refresh: refreshDocument,
    commitUrl,
    requestSection,
    editUrl(value: string) {
      state.urlDraft = value;
      state.invalidUrl = false;
      publish();
    },
  };
}
export type LinkReaderPanelOwner = ReturnType<typeof createLinkReaderPanel>;
