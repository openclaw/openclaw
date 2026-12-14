import type { JSX } from "@solidjs/web";
import type { AgentIdentity } from "./identity-avatar-view.ts";
import { acquireNativeOverlayCutouts } from "./native-overlay-occlusion.ts";
import { listen } from "./reactive/listener.ts";

type ToastDismissReason = "action" | "dismiss" | "disconnected" | "replaced" | "timeout";

export type ToastSeverity = "success" | "info" | "warning" | "error" | "progress";

export type ToastOptions = {
  message: string | Node;
  dedupeKey?: string;
  description?: string;
  anchor?: Element;
  placement?: ToastPlacement;
  severity: ToastSeverity | undefined;
  avatar?: AgentIdentity;
  actionLabel?: string;
  actionHref?: string;
  actionPrimary?: boolean;
  onAction?: (event?: MouseEvent) => void;
  onDismiss?: (reason: ToastDismissReason) => void;
  durationMs?: number | null;
  dismissible?: boolean;
  signal?: AbortSignal;
};

export type ToastPlacement = "top-center" | "top-right";
export type ToastLane = ToastPlacement | "anchored";
export const TOAST_LANES = ["top-center", "top-right"] as const satisfies ToastPlacement[];

export type ToastEntry = {
  readonly id: number;
  readonly options: ToastOptions;
  readonly lane: ToastLane;
  readonly depth?: number;
  readonly active: boolean;
};

export const TOAST_VISIBLE_LIMIT = 3;
const TOAST_DURATION_MS: Record<ToastSeverity | "neutral", number> = {
  neutral: 6_000,
  success: 6_000,
  info: 6_000,
  progress: 6_000,
  warning: 8_000,
  error: 10_000,
};
const TOAST_EXIT_MS = 200;
const ANCHORED_EXIT_FALLBACK_MS = 450;

export function resolveToastAnchorRect(anchor: Element | undefined) {
  const rect = anchor?.isConnected ? anchor.getBoundingClientRect() : null;
  return rect && rect.width > 0 ? rect : null;
}

function activeModalToastLayer() {
  const owner = [...(document.openClawModalLayers ?? [])]
    .findLast((candidate) => candidate.isConnected)
    ?.closest("openclaw-modal-dialog");
  const container = owner?.getOverlayContainer();
  return owner && container ? { owner, container } : undefined;
}

function restingToastLayer() {
  const connected = [...toastContainers].filter(([element]) => element.isConnected);
  return (
    connected.findLast(
      ([element, role]) => role === "drawer" && element.ariaModal === "true",
    )?.[0] ?? connected.findLast(([, role]) => role === "shell")?.[0]
  );
}

const toastContainers = new Map<HTMLElement, "shell" | "drawer">();
const connectedHosts = new Set<OpenClawToastHost>();

export function registerToastContainer(element: HTMLElement, role: "shell" | "drawer") {
  toastContainers.set(element, role);
  return () => toastContainers.delete(element);
}

const queuedToasts: ToastOptions[] = [];

type LiveToast = {
  id: number;
  options: ToastOptions;
  lane: ToastLane;
  remainingMs: number;
  deadline: number;
  timer?: ReturnType<typeof globalThis.setTimeout>;
  exitTimer?: ReturnType<typeof globalThis.setTimeout>;
  stopAbort?: () => void;
  leaving: boolean;
};

let nextToastId = 1;

function toastLane(options: ToastOptions): ToastLane {
  return resolveToastAnchorRect(options.anchor) ? "anchored" : (options.placement ?? "top-center");
}

class ToastOwner {
  constructor(private readonly host: OpenClawToastHost) {}
  private live: LiveToast[] = [];
  private readonly hovered = new Set<ToastLane>();
  private readonly focused = new Set<ToastLane>();
  private readonly lanes = new Map<ToastLane, HTMLElement>();
  private touchOpen: ToastLane | undefined;
  private stopTouchClose: (() => void) | undefined;
  private publishPending = false;
  private homeLayer: HTMLElement | undefined;
  private stopPlacementSync: (() => void) | undefined;
  private stopModalWatch: (() => void) | undefined;
  private stopModalHandoff: (() => void) | undefined;
  private releaseCutouts: (() => void) | undefined;

  laneElement(lane: ToastLane, element: HTMLElement | undefined) {
    if (element) {
      this.lanes.set(lane, element);
    } else {
      this.lanes.delete(lane);
    }
  }

  hover(lane: ToastLane, hovered: boolean) {
    this.setHeld(this.hovered, lane, hovered);
  }

  focus(lane: ToastLane, focused: boolean) {
    this.setHeld(this.focused, lane, focused);
  }

  touch(lane: ToastLane) {
    if (this.touchOpen === lane) {
      return;
    }
    this.closeTouch();
    this.touchOpen = lane;
    this.stopTouchClose = listen(this.host.ownerDocument, "pointerdown", (event) => {
      const element = this.lanes.get(lane);
      if (!(event.target instanceof Node && element?.contains(event.target))) {
        this.closeTouch();
        this.publish();
      }
    });
    this.publish();
  }

  private closeTouch() {
    this.stopTouchClose?.();
    this.stopTouchClose = undefined;
    this.touchOpen = undefined;
  }

  private setHeld(set: Set<ToastLane>, lane: ToastLane, held: boolean) {
    if (set.has(lane) === held) {
      return;
    }
    if (held) {
      set.add(lane);
    } else {
      set.delete(lane);
    }
    this.publish();
  }

  private laneHasFocus(lane: ToastLane) {
    const element = this.lanes.get(lane);
    const root = element?.getRootNode();
    const active = root instanceof ShadowRoot ? root.activeElement : document.activeElement;
    return Boolean(element?.isConnected && active && element.contains(active));
  }

  private isOpen(lane: ToastLane) {
    return this.hovered.has(lane) || this.focused.has(lane) || this.touchOpen === lane;
  }

  connect() {
    connectedHosts.add(this.host);
    this.stopModalWatch ??= listen(this.host.ownerDocument, "overlay-after-show", (event) => {
      const overlay = event.composedPath()[0];
      if (
        this.live.length > 0 &&
        overlay instanceof HTMLElement &&
        overlay.localName === "openclaw-modal-dialog"
      ) {
        this.moveToActiveModal();
      }
    });
    this.stopPlacementSync?.();
    this.stopPlacementSync = undefined;
    const inModal = Boolean(this.host.closest("openclaw-modal-dialog"));
    if (!inModal) {
      const parent = this.host.parentElement;
      this.homeLayer =
        parent !== this.host.ownerDocument.body &&
        parent !== this.host.ownerDocument.documentElement
          ? (parent ?? undefined)
          : undefined;
    }
    const homeLayer = this.homeLayer;
    if (inModal && homeLayer) {
      const syncPlacement = () =>
        this.host.style.setProperty(
          "--app-toast-shell-top",
          getComputedStyle(homeLayer).getPropertyValue("--app-toast-shell-top"),
        );
      syncPlacement();
      this.stopPlacementSync = listen(window, "resize", syncPlacement);
    } else {
      this.host.style.removeProperty("--app-toast-shell-top");
    }
    this.host.popover = "manual";
    this.host.dataset.toastPlacement = this.homeLayer?.matches(".shell") ? "shell" : "overlay";
    this.syncPresentation();
    this.focused.clear();
    for (const [lane, element] of this.lanes) {
      if (element.matches(":hover")) {
        this.hovered.add(lane);
      } else {
        this.hovered.delete(lane);
      }
    }
    this.publish();
    for (const pending of queuedToasts.splice(0)) {
      this.show(pending);
    }
  }

  disconnect() {
    if (this.host.isConnected) {
      return;
    }
    this.stopPlacementSync?.();
    this.stopPlacementSync = undefined;
    this.stopModalWatch?.();
    this.stopModalWatch = undefined;
    this.stopModalHandoff?.();
    this.stopModalHandoff = undefined;
    connectedHosts.delete(this.host);
    this.releaseCutouts?.();
    this.releaseCutouts = undefined;
    if (this.host.closest("openclaw-modal-dialog") && this.restorePresentationLayer()) {
      return;
    }
    this.homeLayer = undefined;
    this.hovered.clear();
    this.focused.clear();
    this.closeTouch();
    for (const toast of this.live.slice()) {
      this.finish(toast, "disconnected");
    }
  }

  restorePresentationLayer(): boolean {
    if (this.moveToActiveModal()) {
      return true;
    }
    const target =
      restingToastLayer() ?? (this.homeLayer?.isConnected ? this.homeLayer : undefined);
    if (!target) {
      return false;
    }
    target.append(this.host);
    return true;
  }

  moveToActiveModal(): boolean {
    const modal = activeModalToastLayer();
    if (!modal) {
      return false;
    }
    if (this.host.parentElement !== modal.container) {
      this.stopModalHandoff?.();
      this.stopModalHandoff = listen(modal.owner, "overlay-after-hide", (event) => {
        if (event.target === modal.owner) {
          this.stopModalHandoff?.();
          this.stopModalHandoff = undefined;
          queueMicrotask(() => this.restorePresentationLayer());
        }
      });
      modal.container.append(this.host);
    }
    return true;
  }

  show(options: ToastOptions) {
    if (options.signal?.aborted) {
      return;
    }
    const lane = toastLane(options);
    for (const toast of this.live) {
      if (
        !toast.leaving &&
        toast.lane === lane &&
        (lane === "anchored" ||
          (options.dedupeKey !== undefined
            ? toast.options.dedupeKey === options.dedupeKey
            : toast.options.dedupeKey === undefined &&
              typeof options.message === "string" &&
              toast.options.message === options.message))
      ) {
        if (
          options.dedupeKey &&
          options.durationMs === null &&
          toast.options.durationMs === null &&
          toast.options.signal === options.signal
        ) {
          toast.options = options;
          this.publish();
          return;
        }
        this.finish(toast, "replaced");
      }
    }
    const id = nextToastId++;
    this.live.unshift({
      id,
      options,
      lane,
      remainingMs: options.durationMs ?? TOAST_DURATION_MS[options.severity ?? "neutral"],
      deadline: 0,
      leaving: false,
      stopAbort:
        options.signal &&
        listen(options.signal, "abort", () => this.dismiss(id, "dismiss"), { once: true }),
    });
    this.publish();
  }

  dismiss(id: number, reason: ToastDismissReason) {
    const toast = this.live.find((candidate) => candidate.id === id);
    if (!toast || toast.leaving) {
      return;
    }
    this.pause(toast);
    if (
      (reason !== "dismiss" && reason !== "timeout") ||
      !this.host.isConnected ||
      globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    ) {
      this.finish(toast, reason);
      return;
    }
    toast.leaving = true;
    toast.exitTimer = globalThis.setTimeout(
      () => this.finish(toast, reason),
      toast.lane === "anchored" ? ANCHORED_EXIT_FALLBACK_MS : TOAST_EXIT_MS,
    );
    this.publish();
  }

  dismissAll(reason: ToastDismissReason) {
    for (const toast of this.live.slice()) {
      this.finish(toast, reason);
    }
  }

  transitionEnd(id: number) {
    const toast = this.live.find((candidate) => candidate.id === id);
    if (toast?.leaving) {
      this.finish(toast, "dismiss");
    }
  }

  private finish(toast: LiveToast, reason: ToastDismissReason) {
    if (!this.live.includes(toast)) {
      return;
    }
    this.pause(toast);
    globalThis.clearTimeout(toast.exitTimer);
    toast.stopAbort?.();
    this.live = this.live.filter((candidate) => candidate !== toast);
    if (!this.live.some((candidate) => candidate.lane === toast.lane)) {
      this.hovered.delete(toast.lane);
      this.focused.delete(toast.lane);
      if (this.touchOpen === toast.lane) {
        this.closeTouch();
      }
    }
    toast.options.onDismiss?.(reason);
    this.publish();
  }

  private pause(toast: LiveToast) {
    if (toast.timer !== undefined) {
      toast.remainingMs = Math.max(0, toast.deadline - performance.now());
      globalThis.clearTimeout(toast.timer);
      toast.timer = undefined;
    }
  }

  private syncTimers() {
    if (!this.host.isConnected) {
      return;
    }
    const depth = new Map<ToastLane, number>();
    for (const toast of this.live) {
      if (toast.leaving) {
        continue;
      }
      const index = depth.get(toast.lane) ?? 0;
      depth.set(toast.lane, index + 1);
      if (
        toast.options.durationMs === null ||
        this.isOpen(toast.lane) ||
        index >= TOAST_VISIBLE_LIMIT
      ) {
        this.pause(toast);
      } else if (toast.timer === undefined) {
        toast.deadline = performance.now() + toast.remainingMs;
        toast.timer = globalThis.setTimeout(() => {
          toast.timer = undefined;
          this.dismiss(toast.id, "timeout");
        }, toast.remainingMs);
      }
    }
  }

  private publish() {
    const depth = new Map<ToastLane, number>();
    this.host.toasts = this.live.map((toast) => {
      if (toast.leaving) {
        return { id: toast.id, options: toast.options, lane: toast.lane, active: false };
      }
      const index = depth.get(toast.lane) ?? 0;
      depth.set(toast.lane, index + 1);
      return { id: toast.id, options: toast.options, lane: toast.lane, depth: index, active: true };
    });
    this.host.open = TOAST_LANES.filter((lane) => this.isOpen(lane));
    this.syncTimers();
  }

  private syncPresentation() {
    if (!this.host.isConnected) {
      return;
    }
    if (this.host.toasts.length > 0) {
      this.host.showPopover();
      this.releaseCutouts ??= acquireNativeOverlayCutouts(() => [
        ...this.host.getElementsByClassName("app-toast"),
        ...this.host.getElementsByClassName("app-toast__dismiss"),
      ]);
    } else {
      this.host.hidePopover();
      this.releaseCutouts?.();
      this.releaseCutouts = undefined;
    }
  }

  afterPropertyChange() {
    if (this.publishPending) {
      return;
    }
    this.publishPending = true;
    queueMicrotask(() => {
      void this.host.updateComplete.then(() => {
        this.publishPending = false;
        this.syncPresentation();
        const lost = [...this.focused].filter((lane) => !this.laneHasFocus(lane));
        if (lost.length > 0) {
          for (const lane of lost) {
            this.focused.delete(lane);
          }
          this.publish();
        }
      });
    });
  }
}

export type ToastProperties = { toasts: readonly ToastEntry[]; open: readonly ToastPlacement[] };
export type ToastMethods = { show(options: ToastOptions): void };
type OpenClawToastHost = HTMLElement &
  ToastProperties &
  ToastMethods & {
    readonly updateComplete: Promise<boolean>;
  };
const owners = new WeakMap<OpenClawToastHost, ToastOwner>();
export function toastOwnerFor(host: OpenClawToastHost) {
  let owner = owners.get(host);
  if (!owner) {
    owner = new ToastOwner(host);
    owners.set(host, owner);
  }
  return owner;
}

export function showToast(options: ToastOptions): boolean {
  if (typeof document === "undefined") {
    return false;
  }
  const host = [...connectedHosts].find((candidate) => candidate.isConnected);
  if (!host) {
    queuedToasts.push(options);
    return false;
  }
  const owner = toastOwnerFor(host);
  owner.moveToActiveModal();
  owner.show(options);
  return true;
}

export function createToastDismissHandlers(props: {
  active?: boolean;
  onDismiss?: (reason: "dismiss") => void;
}): Pick<
  JSX.HTMLAttributes<HTMLDivElement>,
  "onKeyDown" | "onTouchStart" | "onTouchMove" | "onTouchEnd" | "onTouchCancel"
> {
  let swipeStart: Touch | undefined;
  return {
    onKeyDown: (event) => {
      if (event.key === "Escape" && props.onDismiss) {
        event.stopPropagation();
        props.onDismiss?.("dismiss");
      }
    },
    onTouchStart: (event) => {
      swipeStart = undefined;
      if (
        !props.onDismiss ||
        props.active === false ||
        event.touches.length !== 1 ||
        !(event.target instanceof Element) ||
        event.target.closest("a, button, input, select, textarea, summary")
      ) {
        return;
      }
      for (
        let element: Element | null = event.target;
        element && element !== event.currentTarget;
        element = element.parentElement
      ) {
        if (
          element.scrollHeight > element.clientHeight &&
          /^(auto|scroll)$/.test(getComputedStyle(element).overflowY)
        ) {
          return;
        }
      }
      swipeStart = event.touches[0];
    },
    onTouchMove: (event) => {
      const touch = event.touches[0];
      if (!swipeStart || !touch) {
        return;
      }
      if (event.touches.length !== 1 || !event.cancelable) {
        swipeStart = undefined;
        return;
      }
      const dy = touch.clientY - swipeStart.clientY;
      if (dy < -8 && -dy > Math.abs(touch.clientX - swipeStart.clientX)) {
        event.preventDefault();
      }
    },
    onTouchEnd: (event) => {
      const start = swipeStart;
      swipeStart = undefined;
      const end = event.changedTouches[0];
      if (!start || !end || end.identifier !== start.identifier || props.active === false) {
        return;
      }
      const dy = end.clientY - start.clientY;
      if (dy <= -40 && -dy > Math.abs(end.clientX - start.clientX)) {
        event.preventDefault();
        props.onDismiss?.("dismiss");
      }
    },
    onTouchCancel: () => {
      swipeStart = undefined;
    },
  };
}
