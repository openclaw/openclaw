import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { resolveGatewayWebSocketUrl } from "../../lib/gateway-websocket-url.ts";
import { isApplePlatform } from "../../lib/keyboard-shortcut-contract.ts";
import { listen } from "../../lib/reactive/listener.ts";
import type { DesktopSizingMode } from "./desktop-panel-state.ts";

export type DesktopDisconnectDetail = {
  clean: boolean;
  code?: number;
  reason?: string;
};

type DesktopSecurityFailureDetail = {
  reason?: string;
  status?: number;
};

/** noVNC creates and owns the canvas inside the retained desktop surface. */
export function desktopCanvas(surface: HTMLElement | undefined): HTMLCanvasElement | null {
  return surface?.querySelector<HTMLCanvasElement>("canvas") ?? null;
}

/** Connection-local geometry; noVNC still owns canvas scaling and input coordinates. */
function createDesktopViewport(host: HTMLElement) {
  const viewport = host.ownerDocument.createElement("div");
  viewport.style.cssText = "width:100%;height:100%;overflow:hidden";
  const target = host.ownerDocument.createElement("div");
  target.style.cssText = "width:100%;height:100%";
  viewport.append(target);
  host.append(viewport);
  let mode: DesktopSizingMode = "fit";
  let resize: ResizeObserver | undefined;
  let framebuffer: MutationObserver | undefined;

  const update = () => {
    const canvas = desktopCanvas(target);
    if (!canvas?.width || !canvas.height) {
      return;
    }
    const box = viewport.getBoundingClientRect();
    // Decide gutter reservation from the outer box: a classic scrollbar must not
    // remove its own overflow by shrinking clientWidth/clientHeight on the next frame.
    const overflows =
      mode === "fit-height"
        ? box.height * canvas.width > box.width * canvas.height
        : box.width * canvas.height > box.height * canvas.width;
    viewport.style.overflowX = mode === "fit-height" && overflows ? "scroll" : "hidden";
    viewport.style.overflowY = mode === "fit-width" && overflows ? "scroll" : "hidden";
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    // Hidden retained viewers keep their last geometry until presentation resumes.
    if (!width || !height) {
      return;
    }
    // Enlarge only the unconstrained dimension of noVNC's public target. Its
    // normal fit calculation then selects the requested axis, including input scale.
    target.style.width = `${mode === "fit-height" ? Math.max(width, (height * canvas.width) / canvas.height) : width}px`;
    target.style.height = `${mode === "fit-width" ? Math.max(height, (width * canvas.height) / canvas.width) : height}px`;
  };
  const stopObserving = () => {
    resize?.disconnect();
    framebuffer?.disconnect();
    resize = undefined;
    framebuffer = undefined;
  };
  return {
    target,
    setMode(next: DesktopSizingMode) {
      if (next === mode) {
        return;
      }
      mode = next;
      const axis = mode === "fit-height" || mode === "fit-width";
      if (axis) {
        if (!resize) {
          resize = new ResizeObserver(update);
          resize.observe(viewport);
          // Canvas bitmap dimensions are the framebuffer, unlike its scaled CSS size.
          // Child observation also covers noVNC attaching the canvas after connect().
          framebuffer = new MutationObserver(update);
          framebuffer.observe(target, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["width", "height"],
          });
        }
        update();
      } else {
        stopObserving();
        viewport.style.overflow = "hidden";
        target.style.width = "100%";
        target.style.height = "100%";
        viewport.scrollLeft = 0;
        viewport.scrollTop = 0;
      }
    },
    dispose() {
      stopObserving();
      viewport.remove();
    },
  };
}

export type DesktopConnectionHandle = {
  readonly clipboardText?: string;
  disconnect(): void;
  disableInput(): void;
  setPresented(presented: boolean): boolean;
  sendBackspace(): void;
  sendKeyboardEvent(event: KeyboardEvent): void;
  sendText(text: string): void;
  setSizingMode(mode: DesktopSizingMode): void;
};

type RfbClient = EventTarget & {
  background: string;
  disconnect(): void;
  clipboardPasteFrom(text: string): void;
  sendKey(keysym: number, code: string | null, down?: boolean): void;
  scaleViewport: boolean;
  resizeSession: boolean;
  viewOnly: boolean;
};

/** noVNC's raw channel contract, also used for its RTCDataChannel transport. */
export type DesktopRfbChannel = {
  readyState: number;
  binaryType: string;
  protocol: string;
  onopen: (() => void) | null;
  onmessage: ((event: MessageEvent<ArrayBuffer>) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  send(data: Uint8Array): void;
  close(): void;
};

type RfbConstructor = new (
  target: HTMLElement,
  channel: string | WebSocket | DesktopRfbChannel,
  options?: { credentials?: { username?: string; password?: string } },
) => RfbClient;

const loadDefaultRfb = async () => {
  // @novnc/novnc 1.7 exports RFB from the package root; keeping this import
  // here ensures the substantial client stays in the lazy desktop chunk.
  const module = (await retryControlUiImport(() => import("@novnc/novnc"))) as {
    default: RfbConstructor;
  };
  return module.default;
};

/** Thin owner for one noVNC RFB lifecycle. */
export class DesktopClient {
  async connect(
    options: {
      background?: string;
      credentials?: { username?: string; password?: string };
      gatewayUrl?: string;
      isCurrent: () => boolean;
      onConnect?: () => void;
      onClipboardChange?: () => void;
      platform?: string;
      onDisconnect?: (detail: DesktopDisconnectDetail) => void;
      onSecurityFailure?: (detail: DesktopSecurityFailureDetail) => void;
      canResize?: boolean;
      sizingMode?: DesktopSizingMode;
      target: HTMLElement;
      viewOnly: boolean;
    } & (
      | { wsUrl: string; createChannel?: never }
      | { wsUrl?: never; createChannel: () => DesktopRfbChannel }
    ),
  ): Promise<DesktopConnectionHandle> {
    const Rfb = await loadDefaultRfb();
    // The socket claims control before RFB authentication; canceled lazy loads must not open it.
    if (!options.isCurrent()) {
      throw new DOMException("Desktop connection is no longer current", "AbortError");
    }
    let closeDetail: Pick<CloseEvent, "code" | "reason"> | undefined;
    let stopSocketClose: (() => void) | undefined;
    let socket: WebSocket | DesktopRfbChannel;
    if (options.wsUrl !== undefined) {
      const webSocket = new WebSocket(
        resolveGatewayWebSocketUrl(options.wsUrl, options.gatewayUrl),
      );
      // Capture the wire close before noVNC binds its handler and emits disconnect.
      stopSocketClose = listen(
        webSocket,
        "close",
        (event) => {
          closeDetail = { code: event.code, reason: event.reason };
        },
        { once: true },
      );
      socket = webSocket;
    } else {
      socket = options.createChannel();
    }
    const viewport = createDesktopViewport(options.target);
    let rfb: RfbClient;
    try {
      rfb = new Rfb(
        viewport.target,
        socket,
        options.credentials ? { credentials: options.credentials } : undefined,
      );
    } catch (error) {
      stopSocketClose?.();
      socket.close();
      viewport.dispose();
      throw error;
    }
    rfb.background = options.background ?? getComputedStyle(options.target).backgroundColor;
    rfb.viewOnly = options.viewOnly;
    rfb.resizeSession = false;
    let retired = false;
    let inputDisabled = false;
    let presented = true;
    let connected = false;
    let sizingMode = options.sizingMode ?? "fit";
    const dispatchKeyboardEvent = (event: KeyboardEvent) => {
      // noVNC owns translation for both canvas input and the mobile keyboard bridge.
      desktopCanvas(options.target)?.dispatchEvent(event);
    };
    const cloneKeyboardEvent = (event: KeyboardEvent, type = event.type) =>
      new KeyboardEvent(type, {
        key: event.key,
        code: event.code,
        location: event.location,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        metaKey: event.metaKey,
        repeat: event.repeat,
        isComposing: event.isComposing,
        bubbles: true,
        cancelable: true,
      });
    const heldKeys = new Map<string, KeyboardEvent>();
    const activePointers = new Set<number>();
    let clipboardText: string | undefined;
    let copyRequested = false;
    const cancelCopy = () => {
      copyRequested = false;
    };
    const trackKeyDown = (event: KeyboardEvent) => {
      const code = event.code || event.key;
      // noVNC completes virtual presses and macOS CapsLock toggles on keydown.
      if (
        !rfb.viewOnly &&
        !retired &&
        code !== "Unidentified" &&
        !(code === "CapsLock" && isApplePlatform())
      ) {
        heldKeys.set(code, event);
      }
    };
    const trackKeyUp = (event: KeyboardEvent) => heldKeys.delete(event.code || event.key);
    const clearHeldKeys = () => heldKeys.clear();
    const releaseHeldKeys = () => {
      // noVNC's viewOnly setter suppresses ungrab's keyups. Send them through
      // its keyboard owner before setting viewOnly, while the socket can still write.
      for (const event of heldKeys.values()) {
        dispatchKeyboardEvent(cloneKeyboardEvent(event, "keyup"));
      }
      heldKeys.clear();
    };
    const ownsClipboardGesture = () =>
      connected &&
      !rfb.viewOnly &&
      !retired &&
      options.isCurrent() &&
      options.target.ownerDocument.hasFocus() &&
      options.target.contains(options.target.ownerDocument.activeElement);
    const guestMeta = /^(darwin|macos)$/iu.test(options.platform ?? "");
    const clipboardPress = (key: string) => {
      // Keep physical modifiers balanced, including when Command on this computer
      // needs to become Control on the desktop. Shift stays down for terminal paste.
      const held = [...heldKeys.values()].filter((e) => e.key === "Meta" || e.key === "Control");
      for (const event of held) {
        dispatchKeyboardEvent(cloneKeyboardEvent(event, "keyup"));
      }
      const code = guestMeta ? "MetaLeft" : "ControlLeft";
      const keysym = guestMeta ? 0xffeb : 0xffe3;
      rfb.sendKey(keysym, code, true);
      rfb.sendKey(key.charCodeAt(0), "Key" + key.toUpperCase());
      rfb.sendKey(keysym, code, false);
      for (const event of held) {
        dispatchKeyboardEvent(cloneKeyboardEvent(event));
      }
    };
    const clipboardKeyDown = (event: KeyboardEvent) => {
      if (!event.isTrusted || !ownsClipboardGesture() || event.altKey || event.isComposing) {
        return;
      }
      const modifier =
        event.ctrlKey !== event.metaKey && (isApplePlatform() ? event.metaKey : event.ctrlKey);
      const key = event.key.toLowerCase();
      copyRequested = modifier && (key === "c" || key === "x");
      if (copyRequested && (event.metaKey || guestMeta)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        clipboardPress(key);
      } else if (modifier && key === "v") {
        // Let the browser deliver an actual paste, rather than asking the guest
        // to paste its old clipboard or requesting ambient clipboard access.
        event.stopImmediatePropagation();
      }
    };
    const paste = (event: ClipboardEvent) => {
      if (!event.isTrusted || !ownsClipboardGesture()) {
        return;
      }
      event.stopPropagation();
      event.preventDefault();
      if (!event.clipboardData?.types.includes("text/plain")) {
        return;
      }
      rfb.clipboardPasteFrom(event.clipboardData.getData("text/plain"));
      clipboardPress("v");
    };
    const trackPointerDown = (event: PointerEvent) => {
      cancelCopy();
      activePointers.add(event.pointerId);
    };
    const trackPointerUp = (event: PointerEvent) => activePointers.delete(event.pointerId);
    const inputListeners = [
      listen(options.target, "keydown", clipboardKeyDown, true),
      listen(options.target, "paste", paste),
      listen(options.target, "focusout", cancelCopy),
      listen(window, "blur", cancelCopy),
      listen(options.target, "keydown", trackKeyDown, true),
      listen(options.target, "keyup", trackKeyUp, true),
      listen(options.target, "pointerdown", trackPointerDown, true),
      listen(window, "pointerup", trackPointerUp, true),
      listen(window, "pointercancel", trackPointerUp, true),
      listen(window, "blur", clearHeldKeys),
    ];
    const stopInputTracking = () => {
      inputListeners.forEach((stop) => stop());
      heldKeys.clear();
      activePointers.clear();
    };
    const disableInput = () => {
      releaseHeldKeys();
      cancelCopy();
      clipboardText = undefined;
      inputDisabled = true;
      rfb.resizeSession = false;
      rfb.viewOnly = true;
    };
    const applySizing = () => {
      // Provider permission is not negotiated RFB support. noVNC owns negotiation
      // and resize scheduling, but only the current authenticated controller may opt in.
      rfb.resizeSession = false;
      if (retired || !options.isCurrent()) {
        return;
      }
      viewport.setMode(sizingMode);
      rfb.scaleViewport = sizingMode !== "actual";
      rfb.resizeSession =
        presented &&
        connected &&
        !rfb.viewOnly &&
        options.canResize === true &&
        sizingMode === "match";
    };
    applySizing();
    // noVNC's EventTargetMixin ignores listener options, including AbortSignal.
    const stopRfb = [
      listen(rfb, "clipboard", (event) => {
        // A guest can publish clipboard changes without a user copying anything.
        if (retired || rfb.viewOnly || !options.isCurrent()) {
          return;
        }
        // SAFETY: noVNC emits clipboard as a CustomEvent with the decoded text in detail.text.
        const { text } = (event as CustomEvent<{ text: string }>).detail;
        clipboardText = text;
        if (copyRequested && ownsClipboardGesture() && navigator.userActivation?.isActive) {
          cancelCopy();
          void copyToClipboard(text, ownsClipboardGesture);
        }
        options.onClipboardChange?.();
      }),
      listen(rfb, "connect", () => {
        if (retired || !options.isCurrent()) {
          disableInput();
          return;
        }
        connected = true;
        options.onConnect?.();
        applySizing();
      }),
      listen(rfb, "disconnect", (event) => {
        // noVNC's terminal state is permanent; callbacks may synchronously retire this handle.
        retired = true;
        disableInput();
        stopInputTracking();
        stopSocketClose?.();
        stopRfb.forEach((stop) => stop());
        viewport.dispose();
        // SAFETY: noVNC's public disconnect event carries clean, even before the socket closes.
        const { clean } = (event as CustomEvent<{ clean: boolean }>).detail;
        options.onDisconnect?.({ ...closeDetail, clean });
      }),
      listen(rfb, "securityfailure", (event) => {
        disableInput();
        const detail = (event as CustomEvent<DesktopSecurityFailureDetail>).detail ?? {};
        options.onSecurityFailure?.(detail);
      }),
    ];
    return {
      get clipboardText() {
        return rfb.viewOnly ? undefined : clipboardText;
      },
      disconnect: () => {
        if (!retired) {
          retired = true;
          disableInput();
          stopInputTracking();
          rfb.disconnect();
          viewport.dispose();
        }
      },
      disableInput,
      setPresented: (value) => {
        presented = value;
        if (retired || inputDisabled || !options.isCurrent()) {
          return false;
        }
        // noVNC cannot release a drag through its public API after the canvas is
        // hidden. Retire that connection instead of retaining pressed remote buttons.
        if (!presented && activePointers.size > 0) {
          return false;
        }
        if (!presented) {
          cancelCopy();
          clipboardText = undefined;
          releaseHeldKeys();
        }
        rfb.resizeSession = false;
        rfb.viewOnly = !presented || options.viewOnly;
        applySizing();
        return true;
      },
      setSizingMode: (mode) => {
        sizingMode = mode;
        applySizing();
      },
      sendKeyboardEvent: (event) => dispatchKeyboardEvent(cloneKeyboardEvent(event)),
      sendText: (text) => {
        // Mobile IMEs can omit keydown/keyup. "Unidentified" asks noVNC's
        // keyboard owner to translate each inserted character and emit a
        // balanced press/release. Line breaks need Enter rather than Unicode LF.
        const normalizedText = text.replace(/\r\n?/g, "\n");
        for (const character of normalizedText) {
          // noVNC 1.7's DOM key translator only accepts BMP characters. Its
          // public RFB sender supports the full Unicode scalar keysym directly.
          if (character.length === 2) {
            rfb.sendKey(0x01000000 | character.codePointAt(0)!, null);
            continue;
          }
          dispatchKeyboardEvent(
            new KeyboardEvent("keydown", {
              key: character === "\n" ? "Enter" : character,
              code: "Unidentified",
              bubbles: true,
              cancelable: true,
            }),
          );
        }
      },
      sendBackspace: () => rfb.sendKey(0xff08, "Backspace"),
    };
  }
}
