import { isSettingsTakeover } from "../app-navigation.ts";
import { isSessionRouteId, routeIdFromPath } from "../app-route-paths.ts";
import { desktopPanelLayout } from "../components/desktop/desktop-panel-layout.ts";
import { browserPanelLayout, terminalPanelLayout } from "../components/dock-panel-layout.ts";
import { resolveLinkReaderTarget } from "../components/link-reader-target.ts";
import {
  BROWSER_PANEL_TOGGLE_EVENT,
  LINK_READER_PANEL_TOGGLE_EVENT,
  DESKTOP_PANEL_TOGGLE_EVENT,
  TERMINAL_PANEL_TOGGLE_EVENT,
  TERMINAL_PANEL_DOCK_BOTTOM_EVENT,
} from "../components/panel-toggle-contract.ts";
import { rememberSessionPanelToggle } from "../components/session-panel-toggle-buffer.ts";
import { isTerminalAvailable } from "../lib/terminal-availability.ts";
import type { ShellRouteState } from "./app-host-route-state.ts";
import {
  shellComponentElement,
  type ShellComponent,
  type ShellComponentHost,
} from "./app-shell-components.ts";
import type { ApplicationContext } from "./context.ts";
import { lazyShellEvent, type LazyShellEvent } from "./lazy-shell-action.ts";
import { availableLinkReaders } from "./link-reader-routing.ts";
import { isNativeEmbedHost } from "./native-web-chrome.ts";
import { isBrowserPanelSurfaceAvailable, isDesktopPanelAvailable } from "./panel-availability.ts";

export interface ShellPanelHost extends Pick<ShellComponentHost, "elements" | "terminalPanel"> {
  readonly context: ApplicationContext | undefined;
  routeState: ShellRouteState;
  invalidate(): void;
}

export class ShellPanelOwner {
  private readonly restoredPanels = new Set<ShellComponent>();

  constructor(
    private readonly host: ShellPanelHost,
    private readonly requestComponent: (component: ShellComponent, event?: LazyShellEvent) => void,
  ) {}

  private pendingBrowserWidth = 0;

  // Chat defers standalone restoration. Preview the current preference until
  // the first eligible restore, then reserve only what that attempt requested.
  get browserRestoreWidth() {
    if (this.restoredPanels.has("browser")) {
      return Math.min(this.pendingBrowserWidth, browserPanelLayout.maxWidth());
    }
    const saved = browserPanelLayout.load();
    return saved.open && saved.dock === "right" ? saved.width : 0;
  }

  finishBrowserRestore(): void {
    this.restoredPanels.add("browser");
    this.pendingBrowserWidth = 0;
  }

  reset(): void {
    this.restoredPanels.clear();
    this.pendingBrowserWidth = 0;
  }

  restore(): void {
    const host = this.host;
    const context = host.context;
    const gatewaySnapshot = context?.gateway?.snapshot;
    if (!gatewaySnapshot) {
      return;
    }
    const desktopAvailable = isDesktopPanelAvailable(gatewaySnapshot);
    // Only restored open docks load automatically. Explicit actions use the
    // shell's lazy request/replay owner; closed capabilities stay unloaded.
    const sessionRoute = isSessionRouteId(host.routeState.routeId);
    const terminalAvailable = isTerminalAvailable(
      gatewaySnapshot,
      context.config.current.terminalEnabled ?? false,
    );
    const browserAvailable = !sessionRoute && isBrowserPanelSurfaceAvailable(gatewaySnapshot);
    for (const [element, layout, available] of [
      ["terminal", terminalPanelLayout, terminalAvailable],
      ["browser", browserPanelLayout, browserAvailable],
      [
        "desktop",
        desktopPanelLayout,
        !sessionRoute && host.routeState.routeId !== "systems" && desktopAvailable,
      ],
    ] as const) {
      if (!available || this.restoredPanels.has(element)) {
        continue;
      }
      const saved = element === "browser" ? browserPanelLayout.load(Infinity) : layout.load();
      // Consume the attempt even if its import fails: dismissing the error must
      // survive unrelated updates until the context or document lifecycle resets.
      this.restoredPanels.add(element);
      if (element === "browser") {
        this.pendingBrowserWidth = saved.open && saved.dock === "right" ? saved.width : 0;
        if (!saved.open) {
          host.invalidate();
        }
      }
      if (saved.open) {
        this.requestComponent(element);
      }
    }
  }

  private isSessionRoute(): boolean {
    const locationRouteId = routeIdFromPath(
      globalThis.location?.pathname ?? "",
      this.host.context?.basePath ?? "",
    );
    return isSessionRouteId(locationRouteId ?? this.host.routeState.routeId);
  }

  private handleDeferredToggle(panel: "terminal" | "browser", event: Event): void {
    const host = this.host;
    if (this.isSessionRoute()) {
      rememberSessionPanelToggle(panel, event);
      return;
    }
    if (shellComponentElement(host, panel)) {
      return;
    }
    const context = host.context;
    const snapshot = context?.gateway?.snapshot;
    if (
      !snapshot ||
      !(panel === "terminal"
        ? isTerminalAvailable(snapshot, context.config.current.terminalEnabled ?? false)
        : isBrowserPanelSurfaceAvailable(snapshot))
    ) {
      event.preventDefault();
      return;
    }
    this.requestComponent(
      panel,
      lazyShellEvent(
        panel === "terminal" ? TERMINAL_PANEL_TOGGLE_EVENT : BROWSER_PANEL_TOGGLE_EVENT,
        event,
      ),
    );
  }

  readonly handleDeferredTerminalToggle = (event: Event): void =>
    this.handleDeferredToggle("terminal", event);

  readonly handleDeferredTerminalDock = (event: Event): void => {
    if (shellComponentElement(this.host, "terminal")) {
      return;
    }
    const context = this.host.context;
    if (
      context &&
      isTerminalAvailable(context.gateway.snapshot, context.config.current.terminalEnabled ?? false)
    ) {
      this.requestComponent("terminal", lazyShellEvent(TERMINAL_PANEL_DOCK_BOTTOM_EVENT, event));
    }
  };

  readonly handleDeferredBrowserToggle = (event: Event): void =>
    this.handleDeferredToggle("browser", event);

  readonly handleDeferredLinkReaderToggle = (event: Event): void => {
    const host = this.host;
    const snapshot = host.context?.gateway.snapshot;
    const detail = event instanceof CustomEvent ? event.detail : null;
    if (
      !snapshot ||
      isSettingsTakeover(
        host.routeState.routeId,
        host.context?.gateway.snapshot.hello?.controlUiTabs,
        host.routeState.location,
        host.context?.basePath,
      ) ||
      isNativeEmbedHost()
    ) {
      return;
    }
    const readers = availableLinkReaders(snapshot);
    if (
      detail?.open !== false &&
      (!readers.length ||
        (detail?.url !== undefined && !resolveLinkReaderTarget(detail.url, readers)))
    ) {
      return;
    }
    if (this.isSessionRoute()) {
      rememberSessionPanelToggle("link-reader", event);
      event.preventDefault();
      return;
    }
    if (shellComponentElement(host, "link-reader")) {
      return;
    }
    // Acceptance belongs to the shell until the lazy panel can consume the replay.
    event.preventDefault();
    this.requestComponent("link-reader", lazyShellEvent(LINK_READER_PANEL_TOGGLE_EVENT, event));
  };

  readonly handleDeferredDesktopToggle = (event: Event): void => {
    const host = this.host;
    // Systems owns its embedded viewer; never materialize a second shell dock.
    if (host.routeState.routeId === "systems") {
      return;
    }
    if (this.isSessionRoute()) {
      rememberSessionPanelToggle("desktop", event);
      return;
    }
    const context = host.context;
    if (!context || !isDesktopPanelAvailable(context.gateway.snapshot)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (shellComponentElement(host, "desktop")) {
      return;
    }
    this.requestComponent("desktop", lazyShellEvent(DESKTOP_PANEL_TOGGLE_EVENT, event));
  };
}
