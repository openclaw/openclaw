import { cancelLayout, scheduleLayout } from "../../../lib/layout-frame.ts";

export type ChatDetailsElements = {
  pane?: HTMLElement;
  header?: HTMLElement;
  frame?: HTMLElement;
  footer?: HTMLElement;
  getComposerInput?: () => HTMLElement | null;
  focusComposer?: () => void;
};

export const DETAILS_WIDTH = 300;
export const DETAILS_DESKTOP_INLINE_INSET = 13;
export const DETAILS_DOCK_MIN_WIDTH = 768 + 2 * 30 + DETAILS_WIDTH + DETAILS_DESKTOP_INLINE_INSET;

function measureChatDetailsDockingWidth(
  bounds: DOMRect,
  isDesktop: boolean,
  pane?: HTMLElement,
  frame?: HTMLElement,
) {
  let dockingWidth = bounds.width;
  if (isDesktop && pane && frame) {
    const style = getComputedStyle(pane);
    const sideWidth = Number.parseFloat(style.getPropertyValue("--desktop-side-reserve"));
    const dividerWidth = Number.parseFloat(style.getPropertyValue("--desktop-divider-reserve"));
    const conversationIsSide =
      frame.closest("[data-region]")?.getAttribute("data-region") === "side";
    dockingWidth = Number.parseFloat(style.width);
    if (
      !pane.classList.contains("sidebar-region--bottom") &&
      !pane.classList.contains("sidebar-region--expanded")
    ) {
      dockingWidth = conversationIsSide ? sideWidth : dockingWidth - sideWidth - dividerWidth;
    }
  }
  return dockingWidth;
}

export function measureChatDetailsFrame({
  pane,
  frame,
  host,
  mobile,
  conversationVisible,
  isDesktop,
}: ChatDetailsElements & {
  host: HTMLElement;
  mobile: boolean;
  conversationVisible: boolean;
  isDesktop: boolean;
}) {
  const bounds = (
    mobile ? (pane ?? frame) : conversationVisible ? frame : (pane ?? host)
  )?.getBoundingClientRect();
  if (!bounds) {
    return undefined;
  }
  const dockingWidth = measureChatDetailsDockingWidth(bounds, isDesktop, pane, frame);
  let applyFrameWidth: (() => void) | undefined;
  if (isDesktop && frame) {
    const property = "--chat-details-frame-width";
    const width =
      conversationVisible && !mobile && bounds.width === dockingWidth ? "" : `${dockingWidth}px`;
    if (frame.style.getPropertyValue(property) !== width) {
      applyFrameWidth = () => {
        if (width) {
          frame.style.setProperty(property, width);
        } else {
          frame.style.removeProperty(property);
        }
      };
    }
  }
  return { bounds, dockingWidth, applyFrameWidth };
}

export function chatDetailsResizeTargets(elements?: ChatDetailsElements) {
  return [
    elements?.pane,
    elements?.header,
    elements?.frame,
    elements?.footer,
    elements?.getComposerInput?.(),
  ].filter((element): element is HTMLElement => Boolean(element));
}

export function observeChatDetailsDestination(
  pane: HTMLElement | undefined,
  measure: (sideTransition: boolean) => (() => void) | void,
) {
  if (!pane) {
    return () => {};
  }
  let sideTransition = false;
  const observer = new MutationObserver((records) => {
    sideTransition ||= records.some(
      (record) =>
        record.attributeName === "class" &&
        record.oldValue?.split(" ").includes("sidebar-region--open"),
    );
    scheduleLayout(observer, () => {
      const transition = sideTransition;
      sideTransition = false;
      return measure(transition);
    });
  });
  observer.observe(pane, {
    attributes: true,
    attributeFilter: ["class", "style"],
    attributeOldValue: true,
  });
  return () => {
    observer.disconnect();
    cancelLayout(observer);
  };
}

export function measureChatDetailsPosition(
  panel: HTMLElement,
  bounds: DOMRect,
  isDesktop: boolean,
  mobile: boolean,
  conversationVisible: boolean,
  elements: ChatDetailsElements | undefined,
  docked: () => boolean,
  source: () => HTMLElement | undefined,
) {
  if (!isDesktop && panel.classList.contains("chat-details--docked")) {
    return;
  }
  const composer =
    isDesktop && conversationVisible
      ? elements?.getComposerInput?.()?.getBoundingClientRect()
      : undefined;
  const viewport = window.visualViewport;
  const header = (mobile || !conversationVisible) && elements?.header?.getBoundingClientRect();
  const minimumTop = Math.max(
    (header ? header.bottom : bounds.top) + 8,
    (viewport?.offsetTop ?? 0) + 8,
  );
  const viewportRight = (viewport?.offsetLeft ?? 0) + (viewport?.width ?? window.innerWidth);
  const viewportBottom = (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight);
  const footerBounds = conversationVisible ? elements?.footer?.getBoundingClientRect() : undefined;
  const footerTop = footerBounds && footerBounds.height > 0 ? footerBounds.top : bounds.bottom;
  let top = minimumTop;
  let left: number;
  let width: number;
  let bottom: number;
  if (isDesktop) {
    const horizontalBounds = header || bounds;
    const right = Math.min(horizontalBounds.right, viewportRight) - DETAILS_DESKTOP_INLINE_INSET;
    width = Math.min(DETAILS_WIDTH, right - horizontalBounds.left - 8);
    left = right - Math.max(0, width) - (conversationVisible ? bounds.left : 0);
    bottom = Math.min(
      docked() && composer && composer.height > 0 ? composer.bottom : footerTop - 8,
      bounds.bottom - 8,
      viewportBottom - 8,
    );
  } else {
    const minimumLeft = Math.max(bounds.left, viewport?.offsetLeft ?? 0) + 8;
    const right = Math.min(bounds.right, viewportRight) - 8;
    bottom = Math.min(footerTop, bounds.bottom, viewportBottom) - 8;
    const triggerBottom = source()?.getBoundingClientRect().bottom ?? minimumTop;
    top = Math.max(minimumTop, Math.min(triggerBottom + 6, bottom - 120));
    width = mobile ? right - minimumLeft : Math.min(DETAILS_WIDTH, right - minimumLeft);
    left = Math.max(minimumLeft, right - width);
  }
  return () => {
    panel.style.left = `${left}px`;
    panel.style.top = `${top - (isDesktop && conversationVisible ? bounds.top : 0)}px`;
    panel.style.width = `${Math.max(0, width)}px`;
    panel.style.maxHeight = `${Math.max(0, bottom - top)}px`;
    if (isDesktop) {
      panel.style.height = "auto";
    }
  };
}

export function registerChatDetailsElement(
  elements: ChatDetailsElements,
  name: "pane" | "header" | "frame" | "footer",
  element: HTMLElement,
) {
  elements[name] = element;
  return () => {
    if (elements[name] === element) {
      delete elements[name];
    }
  };
}
