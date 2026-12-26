import { Portal } from "@solidjs/web";
import {
  Show,
  createEffect,
  createMemo,
  createSignal,
  lazy,
  onSettled,
  type Element,
} from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import type { MenuHandle } from "../../../components/solid/menu.tsx";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { cancelLayout, scheduleLayout } from "../../../lib/layout-frame.ts";
import type { PresentationValue } from "../../../lib/presentation.ts";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { createResizeObserver } from "../../../lib/reactive/observers.ts";
import { createDocumentVisibility } from "../../../lib/reactive/platform.ts";
import type { MobileDetailsBindings } from "../chat-details-mobile-host-content.tsx";
import { resolveDetailsSession } from "../chat-details-snapshot.ts";
import type { ChatMobileHost } from "../chat-mobile-host.ts";
import { projectSessionPeople } from "../chat-mobile-people.ts";
import { usePanePresentation } from "../chat-pane-presentation.ts";
import {
  DesktopDetailsContent,
  hasDesktopDetailsMachine,
  hasKnownDesktopDetailsContent,
} from "./chat-details-content-presence.ts";
import { ChatDetailsDesktopContent } from "./chat-details-desktop-body.tsx";
import { loadChatDetailsObservers } from "./chat-details-desktop-loader.ts";
import {
  DETAILS_DESKTOP_INLINE_INSET,
  DETAILS_DOCK_MIN_WIDTH,
  DETAILS_WIDTH,
  measureChatDetailsFrame,
  chatDetailsResizeTargets,
  observeChatDetailsDestination,
  measureChatDetailsPosition,
  type ChatDetailsElements,
} from "./chat-details-geometry.ts";
import { ChatDetailsLoading } from "./chat-details-loading.tsx";
import type { DesktopDetailsObservers } from "./chat-details-observers.tsx";
import {
  ProcessDetailsReturnFocus,
  type ProcessDetailsReturn,
} from "./chat-details-process-return.tsx";
import "../../../styles/chat/details.css";
import type { ChatDetailsProps } from "./chat-details-types.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

registerEnglishCatalog(registerChatSessionEnglish);

const ChatDetailsObservers = lazy(loadChatDetailsObservers, {
  export: "ChatDetailsObservers",
});

const ChatDetailsProgress = lazy(() => import("./chat-details-progress.tsx"), {
  export: "ChatDetailsProgress",
});

const ChatDetailsSession = lazy(() => import("./chat-details-session.tsx"), {
  export: "ChatDetailsSession",
});
const ChatDetailsMobileHostContent = lazy(() => import("../chat-details-mobile-host-content.tsx"), {
  export: "ChatDetailsMobileHostContent",
});

export type ChatDetailsViewProps = {
  chat?: ChatDetailsProps;
  elements?: ChatDetailsElements;
  presentation: PresentationValue;
  dockingLayout?: string;
  setRef: (details: ChatDetails | undefined) => void;
  mobile: boolean;
  nativePresentation?: "desktop" | "mobile";
  mobileHost?: ChatMobileHost;
  mobileBindings?: MobileDetailsBindings;
  contentPending?: boolean;
  onRequestDetails?: () => void;
  onPresentPullRequests?: (open: boolean) => void;
  hasPullRequestActivity?: boolean;
  deferDiscovery?: boolean;
  conversationVisible?: boolean;
  conversationMain?: boolean;
  emptySidebar?: boolean;
  externalTrigger?: boolean;
  triggerContent?: Element;
};
export type ChatDetails = {
  open(source: HTMLElement): void;
  close(): void;
  focusReturnedProcess(instanceId: string, source: HTMLButtonElement): void;
  focusTrigger(): void;
};
let nextId = 0;

export function ChatDetails(props: ChatDetailsViewProps) {
  let host!: HTMLElement;
  const isPresented = usePanePresentation(() => props.presentation);
  const isMobile = createMemo(() => props.mobile);
  const isConversationAnchor = createMemo(
    () =>
      props.conversationVisible !== false &&
      (props.nativePresentation !== "desktop" || props.conversationMain !== false),
  );
  const hasExternalTrigger = createMemo(() => props.externalTrigger ?? false);
  const layoutElements = createMemo(() => props.elements);
  const presentation = createMemo(
    () =>
      [
        props.chat?.sessionKey,
        props.chat?.currentAgentId,
        props.chat?.selectedSession?.sessionId,
        props.chat?.gatewayScope,
      ] as const,
    { equals: (before, after) => before.every((value, index) => value === after[index]) },
  );
  const scope = createMemo(() => ({ value: props.chat?.gatewayScope }), {
    equals: (before, after) => before.value === after.value,
  });
  const [choice, setChoice] = createSignal<{
    presentation: ReturnType<typeof presentation>;
    intent: "auto" | "open" | "closed";
  }>((previous) => {
    const current = presentation();
    const presented = isPresented();
    return {
      presentation: current,
      intent:
        previous?.presentation === current && (presented || previous.intent !== "open")
          ? previous.intent
          : "auto",
    };
  });
  const intent = () => choice().intent;
  const desktop = () => props.nativePresentation === "desktop" && !isMobile() && !props.mobileHost;
  let manualChange = false;
  let entrancePending = true;
  const setIntent = (nextIntent: "auto" | "open" | "closed", manual = false) => {
    if (nextIntent === "open") {
      props.onRequestDetails?.();
    }
    manualChange = manual && (nextIntent === "open") !== opened();
    setChoice((previous) => ({ ...previous, intent: nextIntent }));
  };
  const [wideEnough, setWideEnough] = createSignal<boolean>(
    (previous) =>
      previous ??
      (props.chat?.cachedDetails?.docking?.layout === props.dockingLayout &&
        props.chat?.cachedDetails?.docking?.wide === true),
  );
  const canDock = (wide = wideEnough()) => !isMobile() && isConversationAnchor() && wide;
  const wantsPanel = () => intent() === "open" || (intent() === "auto" && canDock());
  const [observers, setObservers] = createSignal<DesktopDetailsObservers>();
  const [sections, setSections] = createSignal(0);
  const retainSection = () => {
    setSections((count) => count + 1);
    return () => setSections((count) => count - 1);
  };
  const hasKnownPeople = createMemo(
    () => projectSessionPeople(resolveDetailsSession(props.chat)).length > 1,
    { lazy: true },
  );
  const observedPresence = () => observers()?.hasKnownContent();
  const knownContent = createMemo(
    () => desktop() && hasKnownDesktopDetailsContent(props.chat, hasKnownPeople, observedPresence),
  );
  const available = () =>
    !desktop() || knownContent() || observers()?.hasContent() || sections() > 0;
  const observeDesktop = () =>
    desktop() && !props.deferDiscovery && isPresented() && (wantsPanel() || !knownContent());
  const observeReceipts = () =>
    desktop() &&
    !props.deferDiscovery &&
    isPresented() &&
    !props.contentPending &&
    Boolean(props.chat?.pullRequestsGateway) &&
    !props.chat?.detailsWorkspace?.git;
  const visible = createDocumentVisibility();
  const opened = () =>
    available() &&
    isPresented() &&
    (props.mobileHost
      ? (props.mobileHost.open || props.mobileHost.exiting) &&
        !props.mobileHost.suspended &&
        props.mobileHost.destination.area === "details" &&
        (!props.mobileHost.destination.page || Boolean(props.mobileHost.destination.page.details))
      : wantsPanel());
  const cachedReady = () =>
    props.chat?.cachedDetails?.subagents !== undefined &&
    props.chat.cachedDetails.automations !== undefined;
  const [sessionOpened] = createSignal<boolean>(
    (previous) =>
      previous ||
      (opened() &&
        (!props.contentPending ||
          cachedReady() ||
          intent() === "open" ||
          !desktop() ||
          hasDesktopDetailsMachine(props.chat) ||
          hasKnownPeople())),
  );
  const [discoveryAdmitted, setDiscoveryAdmitted] = createSignal<boolean>(
    (previous) =>
      previous ||
      (desktop() &&
        (sessionOpened() ||
          (isPresented() && wantsPanel() && props.chat?.cachedDetails !== undefined))),
  );
  const docked = () => opened() && canDock();
  const surface = document.createElement("div");
  surface.style.display = "contents";
  const panelId = `chat-details-${++nextId}`;
  let panel!: HTMLDivElement;
  let trigger!: HTMLButtonElement;
  const [processReturn, setProcessReturn] = createSignal<ProcessDetailsReturn>();
  const focusReturnedProcess = (instanceId: string, source: HTMLButtonElement) => {
    const document = source.ownerDocument;
    if (document.activeElement !== source) {
      return;
    }
    const initialPresentation = presentation();
    const request: ProcessDetailsReturn = {
      instanceId,
      focus: (target) => {
        if (processReturn() !== request || presentation() !== initialPresentation || !opened()) {
          return;
        }
        if (
          !target.disabled &&
          panel.contains(target) &&
          (document.activeElement === document.body || document.activeElement === source)
        ) {
          setProcessReturn(undefined);
          target.focus({ preventScroll: true });
        }
      },
    };
    setProcessReturn(request);
  };
  let opener: { presentation: ReturnType<typeof presentation>; element: HTMLElement } | undefined;
  const focusSource = (
    mobile: boolean,
    externalTrigger: boolean,
    currentPresentation = presentation(),
  ) =>
    mobile || externalTrigger
      ? opener?.presentation === currentPresentation
        ? opener.element
        : undefined
      : trigger;
  let progressMenu: MenuHandle | undefined;
  const isDesktopWaitingForDetails = () =>
    desktop() && isPresented() && !props.contentPending && wantsPanel() && !available();
  const readLayout = () =>
    [
      presentation(),
      opened(),
      docked(),
      isMobile(),
      isConversationAnchor(),
      hasExternalTrigger(),
      Boolean(props.mobileHost),
      props.mobileHost?.detailsMount,
      desktop(),
      isPresented(),
      layoutElements(),
      props.chat?.connected,
      sessionOpened(),
      isDesktopWaitingForDetails(),
      available(),
      opened() ||
        (!props.deferDiscovery &&
          (isDesktopWaitingForDetails() ||
            (isPresented() &&
              !props.contentPending &&
              props.chat?.detailsWorkspace?.git === true))) ||
        (isPresented() &&
          Boolean(
            props.hasPullRequestActivity ||
            props.chat?.githubPublication?.result ||
            (desktop() &&
              ((props.chat?.displayPullRequests ?? props.chat?.pullRequests)?.length ||
                (props.chat?.pullRequestsBranch && !props.chat?.pullRequestsBranchDismissed))),
          )),
      props.onPresentPullRequests,
    ] as const;
  const mountSurface = (layout: ReturnType<typeof readLayout>) => {
    const mobile = layout[3];
    const conversationVisible = layout[4];
    const detailsMount = layout[7];
    const elements = layout[10];
    const parent =
      detailsMount ??
      (mobile ? host : conversationVisible ? (elements?.frame ?? host) : (elements?.pane ?? host));
    if (surface.parentElement !== parent) {
      if (surface.parentElement) {
        hide();
      }
      parent.append(surface);
    }
  };
  const publishDockingWidth = (dockingWidth: number, presented: boolean, isDesktop: boolean) => {
    const wide = dockingWidth >= DETAILS_DOCK_MIN_WIDTH;
    if (presented && dockingWidth > 0 && !wide) {
      entrancePending = false;
    }
    setWideEnough(wide);
    if (isDesktop && props.dockingLayout) {
      props.chat?.onDetailsSnapshot?.({
        docking: { layout: props.dockingLayout, wide: canDock(wide) },
      });
    }
  };
  const destinationLayout = {};
  const measurePosition = (
    layout: ReturnType<typeof readLayout>,
    phase?: "opening" | "side-transition",
    entries?: ResizeObserverEntry[],
  ): (() => void) | void => {
    const [
      currentPresentation,
      open,
      ,
      mobile,
      conversationVisible,
      externalTrigger,
      mobileHost,
      ,
      isDesktop,
      presented,
      elements,
    ] = layout;
    if (mobileHost) {
      return;
    }
    const { pane, frame } = elements ?? {};
    if (
      isDesktop &&
      !open &&
      !layout[14] &&
      conversationVisible &&
      props.emptySidebar &&
      pane &&
      frame &&
      phase !== "side-transition" &&
      !frame.style.getPropertyValue("--chat-details-frame-width")
    ) {
      const size = entries?.find((entry) => entry.target === pane)?.borderBoxSize[0];
      return size ? () => publishDockingWidth(size.inlineSize, presented, true) : undefined;
    }
    const geometry = measureChatDetailsFrame({
      pane,
      frame,
      host,
      mobile,
      conversationVisible,
      isDesktop,
    });
    if (!panel || !geometry) {
      return;
    }
    const { bounds, dockingWidth, applyFrameWidth } = geometry;
    if (applyFrameWidth && phase !== "opening") {
      return () => {
        applyFrameWidth();
        publishDockingWidth(dockingWidth, presented, isDesktop);
        if (open) {
          scheduleLayout(destinationLayout, measureDestination);
        }
      };
    }
    applyFrameWidth?.();
    const staticPanelWrite = open
      ? measureChatDetailsPosition(
          panel,
          bounds,
          isDesktop,
          mobile,
          conversationVisible,
          elements,
          docked,
          () => focusSource(mobile, externalTrigger, currentPresentation),
        )
      : undefined;
    return () => {
      publishDockingWidth(dockingWidth, presented, isDesktop);
      staticPanelWrite?.();
    };
  };
  const position = (layout: ReturnType<typeof readLayout>, entries?: ResizeObserverEntry[]) =>
    measurePosition(layout, undefined, entries)?.();
  const measureDestination = (sideTransition = false) =>
    measurePosition(readLayout(), sideTransition ? "side-transition" : undefined);
  const hide = () => {
    progressMenu?.overlay.request(false);
    if (panel?.matches(":popover-open")) {
      panel.hidePopover?.();
    }
  };
  const close = (restoreFocus = false, manual = false) => {
    setProcessReturn(undefined);
    if (props.mobileHost) {
      props.mobileHost.close();
      return;
    }
    hide();
    setIntent("closed", manual);
    if (restoreFocus && host.isConnected) {
      focusSource(props.mobile, props.externalTrigger ?? false)?.focus({ preventScroll: true });
    }
  };
  const toggle = (event: MouseEvent) => {
    panel.toggleAttribute("data-instant", event.detail === 0);
    if (opened() && sessionOpened()) {
      close(false, true);
      return;
    }
    if (!isPresented()) {
      return;
    }
    setIntent("open", true);
  };
  const openFrom = (source: HTMLElement) => {
    if (!isPresented()) {
      return;
    }
    setProcessReturn(undefined);
    opener = { presentation: presentation(), element: source };
    panel.toggleAttribute("data-instant", source.matches(":focus-visible"));
    if (props.mobileHost) {
      props.mobileHost.navigate({ area: "details" }, source);
      return;
    }
    setIntent("open", true);
  };
  let detailsFocus: ReturnType<typeof presentation> | undefined;
  const ownsEvent = (event: Event) => {
    const path = event.composedPath();
    return path.includes(host) || path.includes(panel);
  };
  const outside = (event: Event) => {
    if (processReturn()) {
      setProcessReturn(undefined);
    }
    if (!ownsEvent(event)) {
      detailsFocus = undefined;
      if (event.target instanceof Element && event.target.closest(".app-toast-lane--top-right")) {
        return;
      }
      if (
        opened() &&
        !props.mobileHost &&
        !docked() &&
        !event
          .composedPath()
          .some(
            (target) =>
              target instanceof Element &&
              target.classList.contains("sidebar-region__right-runtime") &&
              target.closest(".sidebar-region") === props.elements?.pane,
          )
      ) {
        panel.removeAttribute("data-instant");
        close();
      }
    }
  };
  const escape = (event: KeyboardEvent) => {
    if (
      event.key === "Escape" &&
      opened() &&
      (!docked() || panel.contains(document.activeElement)) &&
      !event.defaultPrevented &&
      !event
        .composedPath()
        .some((target) => target instanceof HTMLDialogElement && target.matches(":modal")) &&
      !progressMenu?.overlay.open
    ) {
      event.preventDefault();
      panel.setAttribute("data-instant", "");
      close(true, true);
    }
  };
  const surfacePresentation = createMemo(readLayout, {
    equals: (before, after) => before.every((value, index) => value === after[index]),
  });
  createEffect(surfacePresentation, (layout, previous) => {
    const [
      identity,
      open,
      dock,
      mobile,
      conversationVisible,
      externalTrigger,
      mobileHost,
      ,
      isDesktop,
      presented,
      elements,
      ,
      contentOpened,
    ] = layout;
    const frame = elements?.frame;
    const manual =
      manualChange &&
      previous &&
      identity === previous[0] &&
      presented === previous[9] &&
      open !== previous[1];
    manualChange = false;
    const samePane = previous && identity === previous[0] && presented && previous[9];
    const liveArrival = samePane && open && previous[13];
    const liveRemoval = samePane && previous[1] && layout[13];
    const arriving = open && (liveArrival || (entrancePending && !props.chat?.cachedDetails));
    if (open && contentOpened) {
      entrancePending = false;
    }
    panel.toggleAttribute("data-restoring", isDesktop && !manual && !arriving);
    if (
      !open ||
      (previous &&
        (identity !== previous[0] ||
          dock !== previous[2] ||
          mobile !== previous[3] ||
          mobileHost !== previous[6]))
    ) {
      hide();
    }
    if (surface.parentElement) {
      mountSurface(layout);
    }
    const ownerChanged = layout[16] !== previous?.[16];
    if (ownerChanged) {
      previous?.[16]?.(false);
    }
    if (
      ownerChanged ||
      layout[15] !== previous?.[15] ||
      identity !== previous?.[0] ||
      layout[11] !== previous?.[11]
    ) {
      layout[16]?.(layout[15]);
    }
    panel.hidden = !open;
    if (!layout[14] && previous?.[14] && presented && detailsFocus === identity) {
      detailsFocus = undefined;
      elements?.focusComposer?.();
    }
    if (open || !isDesktop) {
      panel.popover = (isDesktop && conversationVisible) || dock || mobileHost ? null : "manual";
      panel.style.cssText = "";
      panel.classList.toggle("chat-details--docked", dock);
    }
    panel.toggleAttribute("data-open", open);
    frame?.toggleAttribute("data-details-instant", panel.hasAttribute("data-instant"));
    frame?.toggleAttribute(
      "data-details-restoring",
      panel.hasAttribute("data-restoring") && !liveRemoval,
    );
    frame?.style.setProperty(
      "--chat-details-space",
      dock ? `${DETAILS_WIDTH + (isDesktop ? DETAILS_DESKTOP_INLINE_INSET : 0)}px` : "0px",
    );
    if (open && (isDesktop || (!dock && !mobileHost))) {
      measurePosition(layout, "opening")?.();
    }
    if (open && (!isDesktop || !conversationVisible) && !dock && !mobileHost) {
      if (!panel.matches(":popover-open")) {
        panel.showPopover({
          source: focusSource(mobile, externalTrigger, identity),
        });
      }
    }
  });
  const reposition = (entries?: ResizeObserverEntry[]) => {
    const layout = readLayout();
    mountSurface(layout);
    position(layout, entries);
  };
  const resizeTargets = createMemo(() => chatDetailsResizeTargets(props.elements), {
    lazy: true,
    equals: (before, after) =>
      before.length === after.length && before.every((element, index) => element === after[index]),
  });
  createResizeObserver(resizeTargets, (entries) => reposition(entries));
  onSettled(() => {
    props.setRef({
      open: openFrom,
      close: () => close(true),
      focusReturnedProcess,
      focusTrigger: () =>
        focusSource(props.mobile, props.externalTrigger ?? false)?.focus({ preventScroll: true }),
    });
    const pane = layoutElements()?.pane;
    const stopLayout = observeChatDetailsDestination(
      pane && desktop() ? pane : undefined,
      measureDestination,
    );
    const initialLayout = readLayout();
    mountSurface(initialLayout);
    if (!initialLayout[1]) {
      position(initialLayout);
    }
    const repositionViewport = () => {
      if (!desktop() || opened()) {
        reposition();
      }
    };
    const stop = [
      listen(window, "resize", repositionViewport),
      listen(document, "pointerdown", outside),
      listen(document, "focusin", (event) => {
        if (processReturn()) {
          setProcessReturn(undefined);
        }
        detailsFocus = ownsEvent(event) ? presentation() : undefined;
      }),
      listen(window, "keydown", (event) => {
        if (event instanceof KeyboardEvent) {
          escape(event);
        }
      }),
      ...(window.visualViewport
        ? [
            listen(window.visualViewport, "resize", repositionViewport),
            listen(window.visualViewport, "scroll", repositionViewport),
          ]
        : []),
    ];
    return () => {
      props.onPresentPullRequests?.(false);
      props.setRef(undefined);
      stopLayout();
      cancelLayout(destinationLayout);
      stop.forEach((dispose) => dispose());
      hide();
      const frame = props.elements?.frame;
      frame?.style.removeProperty("--chat-details-space");
      frame?.style.removeProperty("--chat-details-frame-width");
      frame?.removeAttribute("data-details-instant");
      frame?.removeAttribute("data-details-restoring");
      surface.remove();
    };
  });
  const hideProgress = () => {
    if (!docked()) {
      close(true);
    }
  };
  function SessionContent(content: { children: Element }) {
    return (
      <Show when={sessionOpened()}>
        <ChatLazyBoundary fallback={!cachedReady() && <ChatDetailsLoading />}>
          {content.children}
        </ChatLazyBoundary>
      </Show>
    );
  }
  return (
    <openclaw-chat-details
      ref={(element) => (host = element)}
      mobile={props.mobile ? "" : undefined}
      hidden={!available()}
    >
      {}
      <Show
        when={
          visible() &&
          (observeDesktop() || observeReceipts()) &&
          !props.contentPending &&
          !discoveryAdmitted()
        }
        keyed
      >
        {(_admitted) => {
          onSettled(() => {
            const start = () => {
              if (observeDesktop() || observeReceipts()) {
                setDiscoveryAdmitted(true);
              }
            };
            if (typeof requestIdleCallback === "function") {
              const id = requestIdleCallback(start, { timeout: 1500 });
              return () => cancelIdleCallback(id);
            }
            const timer = setTimeout(start, 1500);
            return () => clearTimeout(timer);
          });
          return null;
        }}
      </Show>
      <Show when={discoveryAdmitted()}>
        <ChatLazyBoundary>
          <ChatDetailsObservers
            chat={props.chat}
            observing={observeDesktop()}
            observingReceipts={observeDesktop() || observeReceipts()}
            visible={visible()}
            host={() => host}
            onReady={setObservers}
          />
        </ChatLazyBoundary>
      </Show>
      <button
        ref={(element) => (trigger = element)}
        class="chat-details-toggle"
        hidden={props.mobile || props.externalTrigger || !available()}
        type="button"
        aria-label={t("chat.sessionDetails.title")}
        title={props.triggerContent ? t("chat.sessionDetails.title") : undefined}
        aria-controls={panelId}
        aria-expanded={opened() ? "true" : "false"}
        aria-haspopup={docked() ? undefined : "dialog"}
        onClick={toggle}
      >
        <Show
          when={props.triggerContent}
          fallback={
            <>
              <Icon name="listChecks" />
              <span>{t("chat.sessionDetails.title")}</span>
            </>
          }
        >
          {props.triggerContent}
        </Show>
      </button>
      <Portal mount={surface}>
        <div
          ref={[(element) => (panel = element), elementRef(props.chat?.onScrollPortRef)]}
          class="chat-details"
          tabindex={-1}
          data-desktop={desktop() ? "" : undefined}
          data-awaiting-content={desktop() && !sessionOpened() ? "" : undefined}
          inert={desktop() && !opened()}
          id={panelId}
          popover="manual"
          role={docked() ? "complementary" : "dialog"}
          aria-label={t("chat.sessionDetails.title")}
        >
          <Show when={!props.mobileHost && (props.mobile || props.externalTrigger)}>
            <div class="chat-details__toolbar">
              <span>{t("chat.sessionDetails.title")}</span>
              <button
                type="button"
                aria-label={t("chat.sessionDetails.close")}
                onClick={() => close(true, true)}
              >
                <Icon name="x" />
              </button>
            </div>
          </Show>
          <Show when={scope()} keyed>
            {(_scope) => (
              <Show
                when={props.nativePresentation === "desktop"}
                fallback={
                  <Show
                    when={props.mobileHost && props.chat}
                    fallback={
                      <>
                        <SessionContent>
                          <ProcessDetailsReturnFocus value={processReturn}>
                            <ChatDetailsSession
                              props={props.chat}
                              presented={isPresented() && opened()}
                              dismissed={
                                props.mobileHost ? !props.mobileHost.open : intent() === "closed"
                              }
                            />
                          </ProcessDetailsReturnFocus>
                        </SessionContent>
                        <Show
                          when={props.chat?.progressCard || props.chat?.progressCardInitialLoading}
                        >
                          <ChatLazyBoundary>
                            <ChatDetailsProgress
                              onHideProgress={hideProgress}
                              menuRef={(menu) => {
                                progressMenu = menu;
                              }}
                              props={props.chat}
                              presented={isPresented() && opened()}
                            />
                          </ChatLazyBoundary>
                        </Show>
                      </>
                    }
                  >
                    <Show when={presentation()} keyed>
                      {(_identity) => (
                        <SessionContent>
                          <ProcessDetailsReturnFocus value={processReturn}>
                            <ChatDetailsMobileHostContent
                              details={props.chat!}
                              host={props.mobileHost!}
                              bindings={props.mobileBindings}
                              presented={isPresented() && opened()}
                            />
                          </ProcessDetailsReturnFocus>
                        </SessionContent>
                      )}
                    </Show>
                  </Show>
                }
              >
                <Show when={sessionOpened()}>
                  <DesktopDetailsContent value={retainSection}>
                    <ProcessDetailsReturnFocus value={processReturn}>
                      <ChatDetailsDesktopContent
                        observers={observers}
                        observing={observeDesktop()}
                        chat={props.chat}
                        presented={isPresented() && opened()}
                        dismissed={intent() === "closed"}
                        cachedReady={cachedReady()}
                        progressMenuRef={(menu) => {
                          progressMenu = menu;
                        }}
                        onHideProgress={hideProgress}
                      />
                    </ProcessDetailsReturnFocus>
                  </DesktopDetailsContent>
                </Show>
              </Show>
            )}
          </Show>
        </div>
      </Portal>
    </openclaw-chat-details>
  );
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-chat-details": HTMLAttributes<HTMLElement> & { mobile?: string };
    }
  }
}
