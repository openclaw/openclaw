import { onSettled } from "solid-js";
import { createOverlayAnchor, type OverlayPlacement } from "../../../components/overlay-anchor.ts";
import { createOverlay, findOverlayParent } from "../../../components/overlay-lifecycle.ts";
import { registryFor } from "../../../components/overlay-registry.ts";
import "../../../components/solid/overlay.css";
import { consumeTooltipEscape } from "../../../components/tooltip.ts";
import { focusComposerInput } from "../../../lib/composer-input.ts";
import { acquireNativeOverlaySurface } from "../../../lib/native-overlay-occlusion.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { observeResize } from "../../../lib/reactive/observers.ts";

const MOBILE_COMPOSER_OVERLAY_QUERY =
  "(max-width: 640px), (max-width: 932px) and (max-height: 500px) and (orientation: landscape)";

const composerPickerDismissals = new WeakMap<
  Document,
  { owners: Set<symbol>; dispose: () => void }
>();
const CHAT_COMPOSER_DISMISS_INVOCATIONS_EVENT = "openclaw-composer-dismiss-invocations";
type InvocationMenu = { element: HTMLElement; getTextarea: () => HTMLTextAreaElement | null };
const invocationMenus = new WeakMap<Document, Set<InvocationMenu>>();
let nextPickerId = 0;

type PickerChange = (details: HTMLDetailsElement, trigger: HTMLElement) => void;

function placeLinuxNewChatModelPicker(trigger: HTMLElement, surface: HTMLElement, win: Window) {
  const box = trigger.getBoundingClientRect();
  const gap = 8;
  const width = Math.min(416, win.innerWidth - 2 * gap);
  const left = Math.max(
    gap,
    Math.min(win.innerWidth - width - gap, (box.left + box.right - width) / 2),
  );
  const above = box.top - 2 * gap;
  const below = win.innerHeight - box.bottom - 2 * gap;
  const opensAbove = above >= 350 || above >= below;
  const style = surface.style;
  surface.dataset.newChatPickerSide = opensAbove ? "top" : "bottom";
  style.setProperty("--new-chat-picker-left", `${left}px`);
  style.setProperty("--new-chat-picker-width", `${width}px`);
  style.setProperty("--new-chat-picker-max-height", `${Math.max(0, opensAbove ? above : below)}px`);
  style.setProperty("--new-chat-picker-top", opensAbove ? "auto" : `${box.bottom + gap}px`);
  style.setProperty(
    "--new-chat-picker-bottom",
    opensAbove ? `${win.innerHeight - box.top + gap}px` : "auto",
  );
}

function bindChatPickerOverlay(
  details: HTMLDetailsElement,
  trigger: HTMLElement,
  surface: HTMLElement,
  onOpenChange: PickerChange | undefined,
  placement: OverlayPlacement,
  onEscape?: (event: KeyboardEvent) => boolean,
) {
  const overlay = createOverlay(`chat-picker-${++nextPickerId}`, findOverlayParent(trigger), {
    exclusiveGroup: "menu",
    interactionElements: () => [details],
    acquireOcclusion: acquireNativeOverlaySurface,
    onEscape,
  });
  trigger.id = `${overlay.id}-trigger`;
  const desktopPlacement = details.closest("[data-picker-below]")
    ? placement === "top"
      ? "bottom"
      : "bottom-end"
    : placement;
  trigger.setAttribute("aria-haspopup", "dialog");
  trigger.setAttribute("aria-controls", overlay.id);
  surface.id = overlay.id;
  surface.setAttribute("role", "dialog");
  surface.setAttribute("aria-labelledby", trigger.id);
  overlay.bindSurface(surface);
  overlay.bindTrigger(trigger);
  const anchor = createOverlayAnchor(surface, { sameRoot: true });
  const doc = details.ownerDocument;
  const win = doc.defaultView;
  const mobileViewport = win?.matchMedia?.(MOBILE_COMPOSER_OVERLAY_QUERY);
  const composer = details.closest<HTMLElement>(".agent-chat__input");
  const isLinuxNewChatModelPicker = () =>
    trigger.getAttribute("data-chat-model-select") === "true" &&
    Boolean(details.closest(".new-session-page")) &&
    doc.documentElement.matches('html.openclaw-native-desktop[data-native-platform="linux"]');
  const position = () => {
    const mobile = mobileViewport?.matches;
    if (win && !mobile && isLinuxNewChatModelPicker()) {
      if (details.open) {
        placeLinuxNewChatModelPicker(trigger, surface, win);
      }
      return;
    }
    if (mobile) {
      delete surface.dataset.newChatPickerSide;
    }
    anchor.update(mobile ? (composer ?? trigger) : trigger, mobile ? "top-end" : desktopPlacement);
  };
  const sync = (returnFocus = false) => {
    position();
    if (!overlay.request(details.open, returnFocus ? "return" : "none")) {
      details.open = overlay.open;
    }
  };
  details.setAttribute("data-chat-native-picker", "");
  let lastOpen = overlay.open;
  let stopPositioning: (() => void) | undefined;
  const stopTrackingPosition = () => {
    stopPositioning?.();
    stopPositioning = undefined;
  };
  const stop = overlay.subscribe((open) => {
    details.open = open;
    if (open !== lastOpen) {
      lastOpen = open;
      stopTrackingPosition();
      if (open && win && isLinuxNewChatModelPicker()) {
        const onResize = listen(win, "resize", position);
        const onScroll = listen(
          doc,
          "scroll",
          (event) => {
            if (!event.composedPath().includes(surface)) {
              position();
            }
          },
          true,
        );
        const onSizeChange = observeResize(composer ? [trigger, composer] : [trigger], position);
        stopPositioning = () => {
          onResize();
          onScroll();
          onSizeChange();
        };
      }
      onOpenChange?.(details, trigger);
    }
  });
  const toggle = (returnFocus = false) => {
    if (details.open === overlay.open) {
      return;
    }
    sync(returnFocus);
  };
  const activate = (event: Event) => {
    if (event.defaultPrevented || !event.composedPath().includes(trigger)) {
      return;
    }
    event.preventDefault();
    if (trigger.getAttribute("aria-disabled") === "true") {
      return;
    }
    const returnFocus = details.open && overlay.containsFocus();
    details.open = !details.open;
    toggle(returnFocus);
  };
  sync();
  return {
    onClick: activate,
    onToggle: toggle,
    dispose() {
      stopTrackingPosition();
      stop();
      details.removeAttribute("data-chat-native-picker");
      overlay.dispose();
      anchor.dispose();
    },
  };
}

export function createChatPickerOverlay(
  onOpenChange?: PickerChange,
  placement: OverlayPlacement = "top-end",
  onEscape?: (event: KeyboardEvent) => boolean,
) {
  let details!: HTMLDetailsElement;
  let trigger!: HTMLElement;
  let surface!: HTMLElement;
  let binding: ReturnType<typeof bindChatPickerOverlay> | undefined;
  onSettled(() => {
    const current = bindChatPickerOverlay(
      details,
      trigger,
      surface,
      onOpenChange,
      placement,
      onEscape,
    );
    binding = current;
    return () => {
      binding = undefined;
      current.dispose();
    };
  });
  return {
    details: (element: HTMLDetailsElement) => (details = element),
    trigger: (element: HTMLElement) => (trigger = element),
    surface: (element: HTMLElement) => (surface = element),
    onClick: (event: MouseEvent) => binding?.onClick(event),
    onToggle: () => binding?.onToggle(),
  };
}

export function registerChatComposerInvocationMenu(
  element: HTMLElement,
  getTextarea: () => HTMLTextAreaElement | null,
): () => void {
  const doc = element.ownerDocument;
  const menus = invocationMenus.get(doc) ?? new Set<InvocationMenu>();
  const entry = { element, getTextarea };
  menus.add(entry);
  invocationMenus.set(doc, menus);
  return () => menus.delete(entry);
}

export function installChatComposerPickerDismissal(ownerDocument: Document): () => void {
  const dismissal = composerPickerDismissals.get(ownerDocument) ?? {
    owners: new Set<symbol>(),
    dispose: connectChatComposerPickerDismissal(ownerDocument),
  };
  composerPickerDismissals.set(ownerDocument, dismissal);
  const owner = Symbol("composer picker");
  dismissal.owners.add(owner);
  return () => {
    if (!dismissal.owners.delete(owner) || dismissal.owners.size > 0) {
      return;
    }
    composerPickerDismissals.delete(ownerDocument);
    dismissal.dispose();
  };
}

function connectChatComposerPickerDismissal(ownerDocument: Document): () => void {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };

  function dismissChatComposerPickersOutside(event: Event): void {
    const path = event.composedPath();
    for (const { element } of invocationMenus.get(ownerDocument) ?? []) {
      if (element.isConnected && !path.includes(element)) {
        element.parentElement?.dispatchEvent(
          new CustomEvent(CHAT_COMPOSER_DISMISS_INVOCATIONS_EVENT, {
            bubbles: true,
            detail: "outside",
          }),
        );
      }
    }
  }

  function dismissChatComposerPickersOnEscape(event: KeyboardEvent): void {
    if (
      event.isComposing ||
      event.keyCode === 229 ||
      event.defaultPrevented ||
      consumeTooltipEscape(event, ownerDocument) ||
      event.key !== "Escape" ||
      event
        .composedPath()
        .some((node) => node instanceof Element && node.matches(".shell-nav[aria-modal='true']"))
    ) {
      return;
    }
    if (registryFor(ownerDocument).stack.at(-1)?.open) {
      return;
    }
    const menu = [...(invocationMenus.get(ownerDocument) ?? [])].find(
      ({ element }) => element.isConnected,
    );
    if (!menu) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    menu.element.parentElement?.dispatchEvent(
      new CustomEvent(CHAT_COMPOSER_DISMISS_INVOCATIONS_EVENT, {
        bubbles: true,
        detail: "escape",
      }),
    );
    focusComposerInput(menu.getTextarea(), { preventScroll: true });
  }

  listen(ownerDocument, "pointerdown", dismissChatComposerPickersOutside, options);
  if (ownerDocument.defaultView) {
    listen(
      ownerDocument.defaultView,
      "keydown",
      (event) => {
        if (event instanceof KeyboardEvent) {
          dismissChatComposerPickersOnEscape(event);
        }
      },
      options,
    );
  }

  return () => controller.abort();
}
