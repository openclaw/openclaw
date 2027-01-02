import "../../../styles/chat/side-panel.css";
import { Portal } from "@solidjs/web";
import { For, Show, createSignal, onSettled } from "solid-js";
import { registryFor } from "../../../components/overlay-registry.ts";
import { PANEL_HOSTED_TABS_CHANGE_EVENT } from "../../../components/panel-hosted-tabs.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { PanelEmptyState } from "../../../components/solid/panel-empty-state.tsx";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { observeResize } from "../../../lib/reactive/observers.ts";
import { defineSolidBridge } from "../../../lib/solid-bridge.ts";
import { createTabFocus } from "../../../lib/tabs.ts";
import { sidebarPanelDefinitions } from "../chat-pane-embedded-panels.ts";
import { SidebarPanel as SidebarPanelView } from "../chat-pane-embedded-view.tsx";
import {
  isSidebarNewTabActive,
  sidebarMainPanel,
  sidebarSidePanels,
  sidebarActivePanel,
  isSidebarSlotVisible,
  type SidebarPanel,
  type SidebarSlotId,
} from "../sidebar-layout.ts";
import { MobilePanelLauncher } from "./chat-panel-launcher-mobile.tsx";
import type { SidebarPanelHost } from "./chat-sidebar-panel-host.ts";
import { SidebarRegionDivider } from "./chat-sidebar-region-divider.tsx";
import { createSidebarRegionGeometry } from "./chat-sidebar-region-geometry.ts";
import {
  SidebarRegionHeader,
  HOSTED_TAB_REQUESTS,
  closeEmptyMobileHost,
  PanelTypeOption,
  SidebarPanelLauncher,
  sidebarPanelType,
  readRegionHostedTabs,
} from "./chat-sidebar-region-header.tsx";
import type { RegionProps, RegionElement, RegionMethods } from "./chat-sidebar-region-types.ts";

const regionOperations = new WeakMap<
  RegionElement,
  Pick<RegionMethods, "readPanelHost" | "focusActiveSideTab" | "readMobileChromeHeight"> & {
    inputsChanged(key: keyof RegionProps): void;
  }
>();

function Region(props: RegionProps, host: RegionElement) {
  const panelHosts = new Map<SidebarSlotId, SidebarPanelHost>();
  const panelElements = new Map<string, HTMLDivElement>();
  let panelElement: HTMLDivElement | undefined;
  const geometry = createSidebarRegionGeometry(host, props, panelElements, () => panelElement);
  const panelRef = (id: string) =>
    elementRef((element: HTMLDivElement) => {
      panelElements.set(id, element);
      return () => panelElements.delete(id);
    });
  let sideHeader: HTMLElement | null = null;
  let localBack: HTMLElement | undefined;
  const tabFocus = createTabFocus();
  const operations = {
    readMobileChromeHeight: () =>
      (props.mobileHost?.destination.area === "panels"
        ? (sideHeader?.getBoundingClientRect().height ?? 0)
        : 0) + (localBack?.getBoundingClientRect().height ?? 0),
    readPanelHost: (slot: SidebarSlotId) =>
      panelHosts.get(slot) ??
      props.panelDefinitions.find((definition) => definition.slot === slot)?.panelHost ??
      null,
    focusActiveSideTab: tabFocus.focusActive,
    inputsChanged(key: keyof RegionProps) {
      if (key === "visualPresentation") {
        geometry.bindPresentation();
        geometry.schedule();
      }
      if (key === "elements") {
        bindHostedTabsRoot();
      }
      if (
        key === "elements" ||
        key === "layout" ||
        key === "preferredWidth" ||
        key === "panelDefinitions" ||
        key === "availableWidth" ||
        key === "narrow" ||
        key === "presentation"
      ) {
        geometry.schedule();
      }
      if (key === "elements" || key === "sideFocusLocked") {
        scheduleFocusTransition();
      }
    },
  };
  regionOperations.set(host, operations);
  let focusFrame: number | null = null;
  let focusedSurface: Element | null = null;
  let focusBeforeSideLock: HTMLElement | null = null;
  const [hostedRevision, setHostedRevision] = createSignal(0, { ownedWrite: true });
  const refreshHostedTabs = () => {
    setHostedRevision((value) => value + 1);
    geometry.schedule();
  };
  function notifyPanelReady() {
    if (!props.onPanelReady) {
      return;
    }
    queueMicrotask(() =>
      onSettled(() => {
        if (regionOperations.get(host) === operations && host.isConnected) {
          props.onPanelReady?.();
        }
      }),
    );
  }
  const panelHostRegistration = (initialSlot: SidebarSlotId) => (element: SidebarPanelHost) => {
    panelHosts.set(initialSlot, element);
    refreshHostedTabs();
    notifyPanelReady();
    return () => {
      if (panelHosts.get(initialSlot) === element) {
        panelHosts.delete(initialSlot);
      }
    };
  };
  const trackFocus = (event: Event): void => {
    const surface = event
      .composedPath()
      .find(
        (node): node is Element =>
          node instanceof Element && node.matches("[data-region], [data-region-header]"),
      );
    focusedSurface =
      surface && surface.closest(".sidebar-region") === props.elements?.shell ? surface : null;
  };

  const fileBackEvent = "openclaw:native-file-back";
  const closePanel = async (event: Event): Promise<void> => {
    if (event.defaultPrevented || !props.callbacks) {
      return;
    }
    const fileBack = event.type === fileBackEvent;
    const active = fileBack
      ? props.layout.columns[0]?.panels.find((panel) => panel.slot === "workspace")
      : sidebarActivePanel(props.layout);
    if (fileBack) {
      if (!hasNativeFileBack(active)) {
        return;
      }
      const workspace = sidebarPanelType(props.panelDefinitions, "workspace").view?.workspaceState;
      const preview = workspace?.previews.find((entry) => entry.id === workspace.activePreviewId);
      if (preview?.catalogVisible || preview?.content.kind === "mcp-app") {
        return;
      }
    } else if (!props.layout.open || (props.layout.expanded && !props.layout.expandedSide)) {
      return;
    }
    const browserScope = event instanceof CustomEvent ? event.detail?.browserScope : undefined;
    const browserHost = host.readPanelHost("browser");
    const browser =
      typeof browserScope === "string" && browserHost?.dataset.nativeBrowserScope === browserScope
        ? browserHost
        : undefined;
    const frame =
      document.activeElement instanceof HTMLIFrameElement
        ? document.activeElement.closest("[data-region]")
        : null;
    const surface = fileBack
      ? active && panelElements.get(active.id)
      : typeof browserScope === "string"
        ? browser?.closest("[data-region]")
        : (frame ?? focusedSurface);
    const provisional = !fileBack && isSidebarNewTabActive(props.layout);
    if (
      (!active && !provisional) ||
      (props.presentation === "desktop" && active?.slot === "conversation") ||
      !surface?.isConnected ||
      surface.closest(".sidebar-region") !== props.elements?.shell ||
      (!fileBack && !surface.matches('[data-region="side"], [data-region-header="side"]')) ||
      surface.closest('[hidden], [inert], [aria-hidden="true"]')
    ) {
      return;
    }
    const overlays = registryFor(document);
    if (
      document.openClawModalLayers?.size ||
      [...overlays.members.keys()].some(
        ({ surface: modal }) =>
          modal instanceof HTMLDialogElement && modal.open && modal.isConnected,
      )
    ) {
      if (fileBack) {
        event.preventDefault();
        overlays.stack.at(-1)?.request(false);
      }
      return;
    }
    event.preventDefault();
    const header = active && active.id === props.layout.mainPanelId ? null : (sideHeader ?? null);
    focusedSurface = header;
    const restoreFocus = () => {
      if (props.layout.open && focusedSurface === header && header?.isConnected) {
        tabFocus.focusActive();
      }
    };
    const scope = props.panelIdPrefix;
    const mobileScope = props.mobileHost?.scopeKey;
    const isCurrentClose = () =>
      host.isConnected &&
      props.panelIdPrefix === scope &&
      props.mobileHost?.scopeKey === mobileScope;
    const finishClose = async () => {
      await host.updateComplete;
      if (isCurrentClose() && !closeEmptyMobileHost(props, mobileScope)) {
        restoreFocus();
      }
    };
    if (provisional) {
      props.callbacks.newTab?.close();
      await finishClose();
      return;
    }
    if (!active) {
      return;
    }
    const hosted = readRegionHostedTabs(host, active);
    const hostedTabId = hosted?.activeHostedTabId;
    if (hosted && hostedTabId && hosted.hostedTabs.some((tab) => tab.id === hostedTabId)) {
      const closed = await hosted.closeHostedTab(hostedTabId);
      await host.updateComplete;
      if (
        closed !== false &&
        closed !== "verified" &&
        (props.presentation === "desktop" || props.mobileHost) &&
        isCurrentClose() &&
        sidebarActivePanel(props.layout)?.id === active.id &&
        readRegionHostedTabs(host, active) === hosted &&
        hosted.hostedTabs.length === 0
      ) {
        props.callbacks?.closeSlot(active.slot);
        refreshHostedTabs();
      }
      await finishClose();
      return;
    }
    props.callbacks.closeSlot(active.slot);
    refreshHostedTabs();
    await finishClose();
  };

  const openPanelFromLauncher = (slot: SidebarSlotId) => {
    const alreadyOpen = props.layout.columns[0]?.panels.some((panel) => panel.slot === slot);
    if (props.callbacks?.newTab) {
      props.callbacks.newTab.openPanel(slot);
    } else {
      props.callbacks?.openSlot(slot);
    }
    if (!alreadyOpen) {
      return;
    }
    const request = HOSTED_TAB_REQUESTS.find(([panel]) => panel === slot);
    if (request) {
      const event = new CustomEvent(request[1], { detail: { ...request[2] } });
      if (slot !== "browser") {
        host.deliverPanelEvent(slot, event);
        return;
      }
      const panel = host.readPanelHost(slot);
      void host.awaitPanelCommit(slot).then(() => {
        if (
          host.isConnected &&
          panel &&
          host.readPanelHost(slot) === panel &&
          sidebarActivePanel(props.layout)?.slot === slot
        ) {
          host.deliverPanelEvent(slot, event);
        }
      });
    }
  };
  const hasNativeFileBack = (active = sidebarActivePanel(props.layout)) => {
    hostedRevision();
    if (active?.slot !== "workspace") {
      return false;
    }
    const selected = readRegionHostedTabs(host, active)?.activeHostedTabId;
    return Boolean(selected && selected !== "browse");
  };
  const openMobileLauncher = () =>
    props.callbacks?.newTab?.open({ returnPanelId: props.layout.columns[0]?.activePanelId });
  const panelTypes = () => props.panelDefinitions.filter((definition) => definition.available);
  function Empty(view: { panel?: SidebarPanel }) {
    const selectedType = () =>
      view.panel ? sidebarPanelType(props.panelDefinitions, view.panel.slot) : null;
    return (
      <Show
        when={selectedType()}
        fallback={
          <Show
            when={props.presentation === "desktop"}
            fallback={
              <Show
                when={props.mobileHost}
                fallback={
                  <div class="side-panel-empty side-panel-empty--selector">
                    <div class="side-panel-empty__types">
                      <For each={panelTypes()} keyed={(type) => type.slot}>
                        {(type) => (
                          <button
                            class="side-panel-empty__type"
                            type="button"
                            onClick={() => {
                              type().prepare?.();
                              props.callbacks?.openSlot(type().slot);
                            }}
                          >
                            <PanelTypeOption type={type()} />
                          </button>
                        )}
                      </For>
                    </div>
                  </div>
                }
              >
                <MobilePanelLauncher
                  definitions={props.panelDefinitions}
                  onOpen={openPanelFromLauncher}
                  onScrollPortRef={props.onScrollPortRef}
                />
              </Show>
            }
          >
            <SidebarPanelLauncher
              definitions={props.panelDefinitions}
              onOpen={openPanelFromLauncher}
            />
          </Show>
        }
      >
        {(type) => (
          <PanelEmptyState
            presentation={props.presentation}
            icon={<Icon name={type().icon} />}
            heading={type().label}
            description={type().empty.description}
            action={type().empty.action}
          />
        )}
      </Show>
    );
  }
  function Body() {
    const panels = () =>
      props.panelDefinitions.flatMap((definition) =>
        (props.layout.columns[0]?.panels ?? []).filter(
          (panel) => panel.slot === definition.slot && panel.slot !== "conversation",
        ),
      );
    return (
      <div
        class="side-panel__body"
        hidden={Boolean(props.mobileHost?.destination.page)}
        inert={Boolean(props.mobileHost?.destination.page)}
      >
        <For each={panels()} keyed={(panel) => panel.id}>
          {(panel) => {
            return (
              <div
                ref={[panelRef(panel().id)]}
                id={`${props.panelIdPrefix}-${encodeURIComponent(panel().slot)}`}
                class="side-panel__panel"
                role="region"
                aria-label={sidebarPanelType(props.panelDefinitions, panel().slot).label}
                data-panel-slot={panel().slot}
                data-region={panel().id === props.layout.mainPanelId ? "main" : "side"}
                hidden={!isSidebarSlotVisible(props.layout, panel().slot)}
                inert={!isSidebarSlotVisible(props.layout, panel().slot)}
              >
                <SidebarPanelView
                  definition={sidebarPanelType(props.panelDefinitions, panel().slot)}
                  visible={isSidebarSlotVisible(props.layout, panel().slot)}
                  registerPanelHost={panelHostRegistration(panel().slot)}
                />
                <Show
                  when={
                    !sidebarPanelType(props.panelDefinitions, panel().slot).view &&
                    sidebarPanelType(props.panelDefinitions, panel().slot).content == null
                  }
                >
                  <Empty panel={panel()} />
                </Show>
              </div>
            );
          }}
        </For>
        <Show
          when={sidebarSidePanels(props.layout).length === 0 || isSidebarNewTabActive(props.layout)}
        >
          <div
            class="side-panel__empty-body"
            data-region="side"
            id={
              props.mobileHost && isSidebarNewTabActive(props.layout)
                ? `${props.panelIdPrefix}-new-tab`
                : undefined
            }
          >
            <Show
              when={!props.mobileHost && isSidebarNewTabActive(props.layout)}
              fallback={<Empty />}
            >
              <SidebarPanelLauncher
                definitions={props.panelDefinitions}
                onOpen={openPanelFromLauncher}
              />
            </Show>
          </div>
        </Show>
      </div>
    );
  }
  const [mounted] = createSignal(
    (previous = false): boolean =>
      Boolean(props.layout.columns[0]) &&
      (previous ||
        (props.layout.open === true &&
          (!props.layout.expanded || props.layout.expandedSide === true)) ||
        (sidebarMainPanel(props.layout)?.slot ?? "conversation") !== "conversation"),
  );
  function Panel() {
    return (
      <Show when={props.layout.columns[0]}>
        {(column) => (
          <>
            <Show
              when={
                !props.mobileHost &&
                props.layout.open &&
                (props.presentation === "desktop" || (!props.narrow && !props.layout.expanded))
                  ? column()
                  : undefined
              }
            >
              {(value) => (
                <SidebarRegionDivider
                  elements={props.elements}
                  layout={props.layout}
                  availableWidth={props.availableWidth}
                  callbacks={props.callbacks}
                  column={value()}
                  panelElements={panelElements}
                  host={host}
                />
              )}
            </Show>
            <div class="side-panel" ref={(element) => (panelElement = element)}>
              <Show
                when={
                  props.presentation === "desktop" ||
                  Boolean(props.mobileHost) ||
                  sidebarSidePanels(props.layout).length > 0
                }
              >
                <SidebarRegionHeader
                  {...props}
                  host={host}
                  onOpenPanel={openPanelFromLauncher}
                  onOpenMobileLauncher={props.mobileHost ? openMobileLauncher : undefined}
                  hostedRevision={hostedRevision}
                  refreshHostedTabs={refreshHostedTabs}
                  headerRef={(element) => (sideHeader = element)}
                  tabFocus={tabFocus}
                />
              </Show>
              <Show
                when={
                  props.mobileHost?.destination.area === "panels" &&
                  props.mobileHost.destination.backTo &&
                  !hasNativeFileBack() &&
                  props.mobileHost.destination.slot !== "dashboard"
                }
              >
                <div
                  class="chat-mobile-host__local-back"
                  ref={[
                    elementRef((element) => {
                      localBack = element;
                      return () => {
                        localBack = undefined;
                      };
                    }),
                  ]}
                >
                  <button type="button" onClick={() => props.mobileHost?.back()}>
                    <Icon name="chevronLeft" />
                    {t("common.back")}
                  </button>
                  <span>{props.mobileHost?.destination.page?.title}</span>
                </div>
              </Show>
              <Show when={mounted()}>
                <Body />
              </Show>
              <Show
                when={
                  props.mobileHost?.destination.area === "panels"
                    ? props.mobileHost.destination.page
                    : undefined
                }
              >
                {(page) => (
                  <div
                    class="chat-mobile-host__page"
                    data-region="side"
                    ref={[elementRef(props.onScrollPortRef)]}
                  >
                    {page().content}
                  </div>
                )}
              </Show>
            </div>
          </>
        )}
      </Show>
    );
  }
  let previousLock: boolean | undefined;
  let focusQueued = false;
  function scheduleFocusTransition() {
    if (focusQueued) {
      return;
    }
    focusQueued = true;
    onSettled(() => {
      focusQueued = false;
      if (regionOperations.get(host) !== operations || previousLock === props.sideFocusLocked) {
        return;
      }
      previousLock = props.sideFocusLocked;
      const transitionLocked = props.sideFocusLocked;
      const transitionOrigin = props.sideFocusOrigin;
      const transitionOpen = props.layout.open === true;
      const side = props.elements?.outlet;
      const region = props.elements?.shell;
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const inSide = Boolean(active && side?.contains(active));
      if (transitionLocked) {
        const given = transitionOrigin?.() ?? null;
        const origin = active && region?.contains(active) && !inSide ? active : given;
        if (origin) {
          focusBeforeSideLock = origin;
          if (focusFrame !== null) {
            cancelAnimationFrame(focusFrame);
          }
          focusFrame = requestAnimationFrame(() => {
            focusFrame = null;
            const now = document.activeElement;
            const moved = now instanceof HTMLElement && now !== document.body && now !== origin;
            if (props.sideFocusLocked && !moved) {
              tabFocus.focusActive();
            }
          });
        }
        return;
      }
      const before = focusBeforeSideLock;
      focusBeforeSideLock = null;
      const adrift = !active || active === document.body;
      if (!before || !(adrift || (inSide && !transitionOpen))) {
        return;
      }
      before.focus({ preventScroll: true });
      if (document.activeElement !== before) {
        props.elements?.header.focus({ preventScroll: true });
      }
    });
  }
  const listeners = new AbortController();
  const options = { capture: true, signal: listeners.signal };
  let stopHostedTabs = () => {};
  function bindHostedTabsRoot() {
    stopHostedTabs();
    const shell = host.elements?.shell;
    if (!shell) {
      stopHostedTabs = () => {};
      return;
    }
    const onTransition = (event: TransitionEvent) => {
      if (
        props.presentation === "desktop" &&
        event.target instanceof HTMLElement &&
        (event.target === shell || event.target.matches("[data-region], [data-region-header]")) &&
        event.target.closest(".sidebar-region") === shell
      ) {
        geometry.schedule();
      }
    };
    const stops = [
      listen(shell, PANEL_HOSTED_TABS_CHANGE_EVENT, refreshHostedTabs),
      listen(shell, "transitionend", onTransition),
      listen(shell, "transitioncancel", onTransition),
      observeResize([shell], () => geometry.schedule()),
    ];
    stopHostedTabs = () => stops.forEach((stop) => stop());
  }
  bindHostedTabsRoot();
  geometry.bindPresentation();
  listen(document, "pointerdown", trackFocus, options);
  listen(document, "focusin", trackFocus, options);
  const onNativeClose = (event: Event) => void closePanel(event);
  listen(window, "openclaw:native-close-focused-panel", onNativeClose, options);
  listen(window, fileBackEvent, onNativeClose, options);
  onSettled(() => {
    geometry.schedule();
    scheduleFocusTransition();
    notifyPanelReady();
    return () => {
      regionOperations.delete(host);
      geometry.dispose();
      stopHostedTabs();
      listeners.abort();
      focusedSurface = null;
      if (focusFrame !== null) {
        cancelAnimationFrame(focusFrame);
      }
    };
  });
  return (
    <Show when={props.elements}>
      {(elements) => (
        <Portal mount={elements().outlet}>
          <Panel />
        </Portal>
      )}
    </Show>
  );
}

export const ChatSidebarRegion = defineSolidBridge<RegionProps, RegionMethods>(
  "openclaw-chat-sidebar-region",
  Region,
  {
    properties: {
      visualPresentation: { default: undefined, attribute: false },
      elements: { default: null, attribute: false },
      mobileHost: { default: undefined, attribute: false },
      onScrollPortRef: { default: undefined, attribute: false },
      presentation: { default: undefined, attribute: false },
      panelIdPrefix: { default: "", attribute: false },
      conversationTab: { default: undefined, attribute: false },
      layout: { default: { columns: [] }, attribute: false },
      preferredWidth: { default: undefined, attribute: false },
      panelDefinitions: { default: sidebarPanelDefinitions(), attribute: false },
      fetchFavicon: { default: undefined, attribute: false },
      callbacks: { default: null, attribute: false },
      narrow: { default: false },
      sideFocusLocked: { default: false },
      sideFocusOrigin: { default: undefined, attribute: false },
      availableWidth: { default: 0 },
      onPanelReady: { default: undefined, attribute: false },
    },
    methods: {
      readMobileChromeHeight: (host) => regionOperations.get(host)?.readMobileChromeHeight() ?? 0,
      readPanelHost: (host, slot) => regionOperations.get(host)?.readPanelHost(slot) ?? null,
      awaitPanelCommit: async (host, slot) => {
        await host.updateComplete;
        await host.readPanelHost(slot)?.updateComplete;
      },
      activateTerminalHost: (host) => {
        const terminal = host.readPanelHost("terminal");
        if (!terminal?.isConnected || !terminal.activateTerminalHost) {
          return false;
        }
        terminal.activateTerminalHost();
        return true;
      },
      focusActiveSideTab: (host, options) =>
        regionOperations.get(host)?.focusActiveSideTab(options),
      deliverPanelEvent: (host, slot, event) => {
        const panel = host.readPanelHost(slot);
        if (!panel?.handleToggleRequest) {
          return false;
        }
        panel.handleToggleRequest(event);
        return true;
      },
    },
    propertyChanged: (host, key) => regionOperations.get(host)?.inputsChanged(key),
  },
);
declare global {
  interface HTMLElementTagNameMap {
    "openclaw-chat-sidebar-region": RegionElement;
  }
}
