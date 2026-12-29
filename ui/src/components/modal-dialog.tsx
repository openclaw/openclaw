import type { JSX as SolidJSX } from "@solidjs/web";
import { onSettled } from "solid-js";
import { MobileUpdate, updateDialog, setUpdateDialog } from "../app/mobile-update.tsx";
import { acquireNativeOverlayOcclusion } from "../lib/native-overlay-occlusion.ts";
import { composedParent } from "../lib/navigation-click.ts";
import { focusProgrammatically } from "../lib/programmatic-focus.ts";
import { listen } from "../lib/reactive/listener.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../lib/solid-bridge.ts";
import { activeElement, isHtmlElement, tabbableElements } from "./focus-navigation.ts";
import { createOverlay, findOverlayParent } from "./overlay-lifecycle.ts";
import { containsComposed } from "./overlay-registry.ts";
import { ModalDialogContent } from "./solid/modal-dialog.tsx";
import { retainShadowStyles } from "./solid/shadow-styles.ts";
import iconButtonStyles from "./solid/icon-button.css?inline";
import modalStyles from "./solid/modal-dialog.css?inline";
import modalScrollLockStyles from "./solid/modal-scroll-lock.css?inline";
import overlayStyles from "./solid/overlay-shadow.css?inline";

export type ModalDialogProperties = {
  open: boolean;
  manual: boolean;
  nativeBrowserBackdrop: boolean;
  label: string;
  description: string;
  initialFocus?: () => HTMLElement | null;
  onOpenChange: ((open: boolean) => void) | undefined;
};

type ModalDialogMethods = {
  show(): void;
  hide(): void;
  setReturnFocusTarget(target: HTMLElement | null): void;
  getOverlayContainer(): HTMLElement | null;
};

export type OpenClawModalDialog = SolidBridgeElement<ModalDialogProperties, ModalDialogMethods>;

type ModalDialogAttributes = SolidJSX.HTMLAttributes<OpenClawModalDialog> & {
  label: string;
  manual?: boolean;
  "native-browser-backdrop"?: boolean;
  description?: string;
  "prop:onOpenChange"?: ModalDialogProperties["onOpenChange"];
  "prop:initialFocus"?: ModalDialogProperties["initialFocus"];
  "onModal-cancel"?: (event: Event) => void;
};

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-modal-dialog": ModalDialogAttributes;
    }
  }
}

type ModalState = {
  policy?: ModalPolicy;
  returnTarget?: { value: HTMLElement | null };
};
const states = new WeakMap<OpenClawModalDialog, ModalState>();
function stateFor(host: OpenClawModalDialog): ModalState {
  let state = states.get(host);
  if (!state) {
    state = {};
    states.set(host, state);
  }
  return state;
}

const scrollLocks = new WeakMap<Document, Set<HTMLElement>>();

function setModalLayer(host: HTMLElement, open: boolean) {
  const doc = host.ownerDocument;
  const layers = (doc.openClawModalLayers ??= new Set<HTMLElement>());
  const wasOpen = layers.size > 0;
  layers.delete(host);
  if (open) {
    layers.add(host);
  }
  setUpdateDialog([...layers].at(-1));
  if (wasOpen !== layers.size > 0) {
    doc.defaultView?.dispatchEvent(
      new CustomEvent("openclaw:native-modal-state", { detail: { open: layers.size > 0 } }),
    );
  }
}

function acquirePresentation(host: OpenClawModalDialog): () => void {
  const doc = host.ownerDocument;
  const releaseScrollLockStyles = retainShadowStyles(doc, [modalScrollLockStyles]);
  let locks = scrollLocks.get(doc);
  if (!locks) {
    locks = new Set();
    scrollLocks.set(doc, locks);
  }
  locks.add(host);
  if (locks.size === 1) {
    const gutter = (doc.defaultView?.innerWidth ?? 0) - doc.documentElement.clientWidth;
    doc.documentElement.classList.toggle("oc-modal-scroll-gutter", gutter > 1);
  }
  doc.documentElement.classList.add("oc-modal-scroll-lock");
  const releaseOcclusion = acquireNativeOverlayOcclusion(host.nativeBrowserBackdrop);
  return () => {
    releaseOcclusion();
    locks.delete(host);
    if (locks.size === 0) {
      doc.documentElement.classList.remove("oc-modal-scroll-lock");
      doc.documentElement.classList.remove("oc-modal-scroll-gutter");
    }
    releaseScrollLockStyles();
  };
}

function restoreFocus(target: HTMLElement) {
  focusProgrammatically(target, { preventScroll: true });
  target.dispatchEvent(new Event("openclaw:restore-focus"));
}

function isInert(target: Element): boolean {
  for (let element: Element | null = target; element; element = composedParent(element)) {
    if (element.hasAttribute("inert")) {
      return true;
    }
  }
  return false;
}

function isRadioInput(element: HTMLElement): element is HTMLInputElement {
  return element.localName === "input" && element.matches("[type=radio i]");
}

type ModalPolicy = {
  request(open: boolean): void;
  setReturnFocusTarget(target: HTMLElement | null): void;
  getOverlayContainer(): HTMLElement | null;
  bindDialog: (element: HTMLDialogElement) => void;
  bindOverlayContainer: (element: HTMLElement) => void;
  connect(): void;
  disconnect(): void;
};

function createModalPolicy(host: OpenClawModalDialog): ModalPolicy {
  let dialog!: HTMLDialogElement;
  let mounted = false;
  let disposed = false;
  let detaching = false;
  let overlayContainer: HTMLElement | null = null;
  let programmatic = false;
  let dismissing = false;
  let returnFocus: HTMLElement | null = null;
  let returnFocusCaptured = false;
  let returnOverride: HTMLElement | null | undefined;
  let returnFocusPending = false;
  let openingInteraction = false;
  let initialFocusPending = false;
  let focusBeforeChrome: HTMLElement | null = null;
  let reportedOpen = false;
  let publication = 0;
  let focusReturnVersion = 0;

  const isFocusGuard = (element: HTMLElement) =>
    element.parentElement === dialog && element.hasAttribute("data-modal-focus-edge");

  const focusInitialContent = (initial = false) => {
    if (!host.isConnected || !dialog.open) {
      return;
    }
    const active = activeElement(host);
    const autofocus = host.initialFocus?.();
    if (
      active &&
      active !== dialog &&
      !isFocusGuard(active) &&
      containsComposed(dialog, active) &&
      (!initial || active === autofocus)
    ) {
      if (initial) {
        focusProgrammatically(active, { preventScroll: true });
      }
      return;
    }
    const target =
      focusBeforeChrome?.isConnected && containsComposed(dialog, focusBeforeChrome)
        ? focusBeforeChrome
        : (autofocus ?? dialog);
    if (initial || target !== active) {
      focusProgrammatically(target, { preventScroll: true });
    }
  };

  const clearReturnFocus = () => {
    returnFocus = null;
    returnFocusCaptured = false;
    returnOverride = undefined;
    returnFocusPending = false;
  };

  const restoreReturnFocus = () => {
    if (dialog.open || !returnFocusCaptured) {
      return;
    }
    const target = returnOverride === undefined ? returnFocus : returnOverride;
    const original = returnFocus;
    const suppressed = returnOverride === null;
    const active = activeElement(host);
    const mayRestore =
      !active ||
      active === host.ownerDocument.body ||
      active === host.ownerDocument.documentElement ||
      active === returnFocus ||
      containsComposed(dialog, active);
    if (suppressed && active === original) {
      original?.blur();
    }
    if (!target?.isConnected || !mayRestore) {
      clearReturnFocus();
      return;
    }
    if (!isInert(target) && !target.matches(":disabled")) {
      clearReturnFocus();
      restoreFocus(target);
      return;
    }
    returnFocusPending = true;
    const version = ++focusReturnVersion;
    const connected = host.isConnected;
    queueMicrotask(() => {
      if (version !== focusReturnVersion || host.isConnected !== connected || dialog.open) {
        return;
      }
      if (!target.isConnected || activeElement(host) !== active) {
        clearReturnFocus();
        return;
      }
      if (!isInert(target) && !target.matches(":disabled")) {
        clearReturnFocus();
        restoreFocus(target);
      }
    });
  };

  const finishInitialFocus = () => {
    if (initialFocusPending) {
      focusInitialContent(!openingInteraction);
      initialFocusPending = false;
    }
  };

  const dispatch = (type: string, cancelable = false) =>
    host.dispatchEvent(new CustomEvent(type, { bubbles: true, composed: true, cancelable }));

  const overlay = createOverlay("modal-dialog", undefined, {
    dispatchLifecycleEvent(type, cancelable) {
      if (type === "overlay-hide") {
        dismissing = true;
        try {
          let accepted = true;
          if (!programmatic && !detaching && cancelable) {
            accepted = host.dispatchEvent(
              new CustomEvent("modal-cancel", {
                bubbles: true,
                composed: true,
                cancelable: true,
              }),
            );
          }
          return dispatch(type, cancelable) && accepted;
        } finally {
          dismissing = false;
        }
      }
      if (type === "overlay-after-show") {
        focusInitialContent();
      } else if (type === "overlay-after-hide") {
        restoreReturnFocus();
      }
      return dispatch(type, cancelable);
    },
    onRootChange: (root) =>
      retainShadowStyles(root, [
        ...("host" in root ? [overlayStyles] : []),
        iconButtonStyles,
        modalStyles,
      ]),
    native: {
      isOpen: () => dialog.open,
      show: () => {
        focusReturnVersion += 1;
        if (!dialog.open) {
          if (returnFocusPending) {
            clearReturnFocus();
          }
          returnFocus = activeElement(host);
          returnFocusCaptured = true;
          if (returnFocus) {
            overlay.setReturnTarget(returnFocus);
          }
        }
        openingInteraction = false;
        initialFocusPending = true;
        focusBeforeChrome = null;
        dialog.showModal();
        if (overlay.open) {
          finishInitialFocus();
        }
      },
      hide: () => dialog.close(),
    },
    dismissOutsidePointer: false,
    dismissOutsideFocus: false,
    dismissEscape: false,
    onInitialFocus: finishInitialFocus,
    acquireOcclusion: () => acquirePresentation(host),
  });

  const publishOpen = (open: boolean, force = false) => {
    if (detaching || disposed || !host.isConnected) {
      return;
    }
    const changed = force || reportedOpen !== open;
    if (changed) {
      reportedOpen = open;
      publication += 1;
    }
    host.open = open;
    if (changed) {
      host.onOpenChange?.(open);
    }
  };

  const request = (next: boolean, controlled = true) => {
    if (disposed || (!next && dismissing)) {
      return;
    }
    if (!mounted || !host.isConnected) {
      host.open = next;
      return;
    }
    if (next) {
      overlay.setParent(findOverlayParent(host));
    }
    const previousProgrammatic = programmatic;
    programmatic = controlled;
    const beforePublication = publication;
    try {
      const accepted = overlay.request(next, next ? "first" : "none");
      if (beforePublication === publication) {
        publishOpen(overlay.open, !accepted && overlay.open !== next);
      }
    } finally {
      programmatic = previousProgrammatic;
    }
  };
  const policy: ModalPolicy = {
    request,
    setReturnFocusTarget(target) {
      if (returnFocusPending) {
        focusReturnVersion += 1;
        clearReturnFocus();
      }
      returnOverride = target;
    },
    getOverlayContainer: () => overlayContainer,
    bindDialog(element) {
      dialog = element;
    },
    bindOverlayContainer(element) {
      overlayContainer = element;
    },
    connect() {
      focusReturnVersion += 1;
      if (returnFocusPending) {
        clearReturnFocus();
      }
      request(host.open);
    },
    disconnect() {
      focusReturnVersion += 1;
      detaching = true;
      try {
        overlay.retire();
        setModalLayer(host, false);
        restoreReturnFocus();
      } finally {
        detaching = false;
      }
    },
  };
  const state = stateFor(host);
  state.policy = policy;

  const cancel = (event: Event) => {
    if (event.target === dialog) {
      event.preventDefault();
      event.stopPropagation();
      request(false, false);
    }
  };
  let openingPress: PointerEvent | undefined;
  const clearOpeningPress = () => {
    openingPress = undefined;
  };
  const pointerdown = (event: PointerEvent) => {
    openingPress =
      overlay.phase === "opening" && event.isPrimary && event.button === 0 ? event : undefined;
    if (initialFocusPending) {
      openingInteraction = true;
    }
  };
  const cancelOpeningDrag = (event: MouseEvent) => {
    if (
      openingPress &&
      Math.hypot(event.clientX - openingPress.clientX, event.clientY - openingPress.clientY) > 4
    ) {
      clearOpeningPress();
    }
  };
  const recoverOpeningClick = (event: MouseEvent) => {
    cancelOpeningDrag(event);
    const press = openingPress;
    clearOpeningPress();
    if (
      !press ||
      !event.detail ||
      !(press.target instanceof Element) ||
      !isHtmlElement(event.target)
    ) {
      return;
    }
    const close = press.target.closest<HTMLButtonElement>("button.oc-dialog__close:enabled");
    if (
      !close ||
      close === event.target ||
      !event.target.contains(close) ||
      close.closest("dialog") !== dialog
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    close.click();
  };
  const mousedown = (event: MouseEvent) => {
    if (event.target === dialog && event.button === 0 && event.detail === 1) {
      event.preventDefault();
      request(false, false);
    }
  };
  const keydown = (event: KeyboardEvent) => {
    if (initialFocusPending) {
      openingInteraction = true;
    }
    if (
      event.key === "Tab" &&
      !event.defaultPrevented &&
      event.target === dialog &&
      tabbableElements(dialog.children).next().done
    ) {
      event.preventDefault();
    }
  };
  const focusin = (event: FocusEvent) => {
    if (isHtmlElement(event.target) && isFocusGuard(event.target)) {
      const eligible = [...tabbableElements(dialog.children)];
      const tabbable = eligible.filter((element) => {
        if (!isRadioInput(element) || !element.name) {
          return true;
        }
        const group = eligible.filter(
          (candidate): candidate is HTMLInputElement =>
            isRadioInput(candidate) &&
            candidate.name === element.name &&
            candidate.form === element.form &&
            candidate.getRootNode() === element.getRootNode(),
        );
        return element === (group.find((radio) => radio.checked) ?? group[0]);
      });
      const backwards =
        event.target.dataset.modalFocusEdge === "start" &&
        (!initialFocusPending || openingInteraction);
      const target = backwards ? tabbable.at(-1) : tabbable[0];
      (target ?? dialog).focus({ preventScroll: true });
      return;
    }
    if (event.target === dialog) {
      if (initialFocusPending && !openingInteraction) {
        return;
      }
      focusBeforeChrome =
        isHtmlElement(event.relatedTarget) &&
        !isFocusGuard(event.relatedTarget) &&
        containsComposed(dialog, event.relatedTarget)
          ? event.relatedTarget
          : null;
      focusInitialContent();
    }
  };
  onSettled(() => {
    mounted = true;
    const stopListeners = [
      listen(dialog, "cancel", cancel),
      listen(dialog, "pointerdown", pointerdown, true),
      listen(dialog, "pointermove", cancelOpeningDrag, true),
      listen(dialog, "pointercancel", clearOpeningPress, true),
      listen(dialog, "click", recoverOpeningClick, true),
      listen(dialog, "mousedown", { handleEvent: mousedown }, true),
      listen(dialog, "keydown", { handleEvent: keydown }, true),
      listen(dialog, "focusin", { handleEvent: focusin }),
    ];
    overlay.bindSurface(dialog);
    overlay.setParent(findOverlayParent(host));
    overlay.subscribe((open) => {
      setModalLayer(host, open && host.isConnected);
      if (!open) {
        clearOpeningPress();
        initialFocusPending = false;
        restoreReturnFocus();
      }
      publishOpen(open);
    });
    if (state.returnTarget) {
      returnOverride = state.returnTarget.value;
      state.returnTarget = undefined;
    }
    request(host.open);
    return () => {
      disposed = true;
      detaching = true;
      mounted = false;
      overlay.dispose();
      setModalLayer(host, false);
      restoreReturnFocus();
      stopListeners.forEach((stop) => stop());
      if (state.policy === policy) {
        state.policy = undefined;
      }
    };
  });

  return policy;
}

export const ModalDialog = defineSolidBridge<ModalDialogProperties, ModalDialogMethods>(
  "openclaw-modal-dialog",
  (props, host) => {
    const policy = createModalPolicy(host);
    return (
      <ModalDialogContent
        notice={<MobileUpdate enabled={updateDialog() === host} layer="dialog" />}
        bindDialog={policy.bindDialog}
        bindOverlayContainer={policy.bindOverlayContainer}
        label={props.label}
        description={props.description}
      >
        {props.children}
      </ModalDialogContent>
    );
  },
  {
    properties: {
      open: { default: true, type: Boolean },
      manual: { default: false, type: Boolean, reflect: true },
      nativeBrowserBackdrop: {
        default: false,
        type: Boolean,
        attribute: "native-browser-backdrop",
      },
      label: { default: "", type: String },
      description: { default: "", type: String },
      initialFocus: { default: undefined, attribute: false },
      onOpenChange: { default: undefined, attribute: false },
    },
    propertyChanged(host, key) {
      if (key === "open") {
        states.get(host)?.policy?.request(host.open);
      }
    },
    connected(host) {
      if (host.manual) {
        host.open = false;
      }
      states.get(host)?.policy?.connect();
    },
    disconnected(host) {
      states.get(host)?.policy?.disconnect();
    },
    methods: {
      show(host) {
        const policy = states.get(host)?.policy;
        if (policy) {
          policy.request(true);
        } else {
          host.open = true;
        }
      },
      hide(host) {
        const policy = states.get(host)?.policy;
        if (policy) {
          policy.request(false);
        } else {
          host.open = false;
        }
      },
      setReturnFocusTarget(host, target) {
        const state = stateFor(host);
        if (state.policy) {
          state.policy.setReturnFocusTarget(target);
        } else {
          state.returnTarget = { value: target };
        }
      },
      getOverlayContainer(host) {
        return states.get(host)?.policy?.getOverlayContainer() ?? null;
      },
    },
  },
);

export const OpenClawModalDialog = ModalDialog.Element;

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-modal-dialog": OpenClawModalDialog;
  }
}
