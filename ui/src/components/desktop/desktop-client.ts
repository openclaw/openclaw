import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { resolveGatewayWebSocketUrl } from "../../lib/gateway-websocket-url.ts";
import { isApplePlatform } from "../../lib/keyboard-shortcut-contract.ts";
import { listen } from "../../lib/reactive/listener.ts";
import type { DesktopSizingMode } from "./desktop-panel-state.ts";
import { openDesktopSocket } from "./desktop-socket.ts";
import { observeNoVncFirstImage, type NoVncFirstImageHost } from "./novnc-first-image.ts";

const MAX_NATIVE_CLIPBOARD_BYTES = 16 * 1024;

export type DesktopDisconnectDetail = {
  clean: boolean;
  code?: number;
  reason?: string;
};

type DesktopSecurityFailureDetail = {
  reason?: string;
  status?: number;
};

export function desktopCanvas(surface: HTMLElement | undefined): HTMLCanvasElement | null {
  return surface?.querySelector<HTMLCanvasElement>("canvas") ?? null;
}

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
    const overflows =
      mode === "fit-height"
        ? box.height * canvas.width > box.width * canvas.height
        : box.width * canvas.height > box.height * canvas.width;
    viewport.style.overflowX = mode === "fit-height" && overflows ? "scroll" : "hidden";
    viewport.style.overflowY = mode === "fit-width" && overflows ? "scroll" : "hidden";
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    if (!width || !height) {
      return;
    }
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
  readonly rejectedPasteLimitKiB?: number;
  sendNativePaste?(text: string): void;
  disconnect(): void;
  disableInput(): void;
  setPresented(presented: boolean): boolean;
  sendBackspace(): void;
  sendKeyboardEvent(event: KeyboardEvent): void;
  sendText(text: string): void;
  setSizingMode(mode: DesktopSizingMode): void;
};

type RfbClient = EventTarget &
  NoVncFirstImageHost & {
    background: string;
    disconnect(): void;
    clipboardPasteFrom(text: string): void;
    sendKey(keysym: number, code: string | null, down?: boolean): void;
    scaleViewport: boolean;
    resizeSession: boolean;
    viewOnly: boolean;
  };

type RfbConstructor = new (
  target: HTMLElement,
  channel: string | WebSocket,
  options?: { credentials?: { username?: string; password?: string } },
) => RfbClient;

const loadDefaultRfb = async () => {
  const module = (await retryControlUiImport(() => import("@novnc/novnc"))) as {
    default: RfbConstructor;
  };
  return module.default;
};

export class DesktopClient {
  async connect(options: {
    background?: string;
    credentials?: { username?: string; password?: string };
    gatewayUrl?: string;
    isCurrent: () => boolean;
    onConnect?: () => void;
    onClipboardChange?: () => void;
    platform?: string;
    nativeInput?: boolean;
    onDisconnect?: (detail: DesktopDisconnectDetail) => void;
    onSecurityFailure?: (detail: DesktopSecurityFailureDetail) => void;
    canResize?: boolean;
    sizingMode?: DesktopSizingMode;
    target: HTMLElement;
    viewOnly: boolean;
    wsUrl: string;
  }): Promise<DesktopConnectionHandle> {
    const Rfb = await loadDefaultRfb();
    const wsUrl = resolveGatewayWebSocketUrl(options.wsUrl, options.gatewayUrl);
    if (!options.isCurrent()) {
      throw new DOMException("Desktop connection is no longer current", "AbortError");
    }
    const socket = openDesktopSocket(wsUrl);
    let closeDetail: Pick<CloseEvent, "code" | "reason"> | undefined;
    const trackSocketClose = (event: CloseEvent) => {
      closeDetail = { code: event.code, reason: event.reason };
    };
    const stopSocketClose = listen(socket, "close", trackSocketClose, { once: true });
    const viewport = createDesktopViewport(options.target);
    let rfb: RfbClient;
    try {
      rfb = new Rfb(
        viewport.target,
        socket,
        options.credentials ? { credentials: options.credentials } : undefined,
      );
    } catch (error) {
      viewport.dispose();
      throw error;
    }
    if (options.nativeInput) {
      const sendKey = rfb.sendKey.bind(rfb);
      rfb.sendKey = (keysym, code, down) =>
        sendKey(code === "MetaLeft" && keysym === 0xffe9 ? 0xffeb : keysym, code, down);
    }
    rfb.background = options.background ?? getComputedStyle(options.target).backgroundColor;
    // Authentication is not proof of a usable image; noVNC must not grab input yet.
    rfb.viewOnly = true;
    rfb.resizeSession = false;
    let retired = false;
    let inputDisabled = false;
    let presented = true;
    let connected = false;
    let authenticated = false;
    let firstImage = false;
    let stopFirstImage = () => {};
    const canInput = () =>
      connected &&
      !retired &&
      !inputDisabled &&
      presented &&
      !options.viewOnly &&
      options.isCurrent();
    let sizingMode = options.sizingMode ?? "fit";
    const dispatchKeyboardEvent = (event: KeyboardEvent) => {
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
    let pasteTooLarge = false;
    let copyRequested = false;
    const cancelCopy = () => {
      copyRequested = false;
    };
    const trackKeyDown = (event: KeyboardEvent) => {
      const code = event.code || event.key;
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
      const held = [...heldKeys.values()].filter(
        (e) =>
          e.key === "Meta" ||
          e.key === "Control" ||
          (options.nativeInput && key === "v" && (e.key === "Shift" || e.key === "Alt")),
      );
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
        event.stopImmediatePropagation();
      }
    };
    const sendNativePaste = (text: string) => {
      if (!canInput()) {
        return;
      }
      const bytes = new TextEncoder().encode(text);
      const rejected = bytes.length > MAX_NATIVE_CLIPBOARD_BYTES;
      if (pasteTooLarge !== rejected) {
        pasteTooLarge = rejected;
        options.onClipboardChange?.();
      }
      if (!rejected && bytes.length) {
        rfb.clipboardPasteFrom(String.fromCharCode(...bytes));
        clipboardPress("v");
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
      const text = event.clipboardData.getData("text/plain");
      if (options.nativeInput) {
        sendNativePaste(text);
      } else {
        rfb.clipboardPasteFrom(text);
        clipboardPress("v");
      }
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
    const markConnected = () => {
      if (
        connected ||
        !authenticated ||
        !firstImage ||
        retired ||
        inputDisabled ||
        !options.isCurrent()
      ) {
        return;
      }
      connected = true;
      clearTimeout(connectionTimer);
      rfb.viewOnly = !presented || options.viewOnly;
      options.onConnect?.();
      applySizing();
    };
    const retire = () => {
      retired = true;
      stopFirstImage();
      clearTimeout(connectionTimer);
      disableInput();
      stopInputTracking();
      stopSocketClose();
      stopRfb.forEach((stop) => stop());
      viewport.dispose();
    };
    const disconnect = () => {
      if (!retired) {
        retire();
        rfb.disconnect();
      }
    };
    // noVNC's EventTargetMixin ignores listener options, including AbortSignal.
    const stopRfb = [
      listen(rfb, "clipboard", (event) => {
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
        authenticated = true;
        markConnected();
      }),
      listen(rfb, "disconnect", (event) => {
        // noVNC's terminal state is permanent; callbacks may synchronously retire this handle.
        retire();
        // SAFETY: noVNC's public disconnect event carries clean, even before the socket closes.
        const { clean } = (event as CustomEvent<{ clean: boolean }>).detail;
        options.onDisconnect?.({ ...closeDetail, clean });
      }),
      listen(rfb, "securityfailure", (event) => {
        clearTimeout(connectionTimer);
        disableInput();
        const detail = (event as CustomEvent<DesktopSecurityFailureDetail>).detail ?? {};
        options.onSecurityFailure?.(detail);
      }),
    ];
    // Bound both authentication and the first primary image; metadata alone
    // must neither enable control nor leave an unbounded blank viewer.
    const connectionTimer = setTimeout(() => {
      disconnect();
      if (options.isCurrent()) {
        options.onDisconnect?.({ clean: false });
      }
    }, 30_000);
    try {
      stopFirstImage = observeNoVncFirstImage(rfb, options.isCurrent, () => {
        firstImage = true;
        markConnected();
      });
    } catch (error) {
      disconnect();
      throw error;
    }
    return {
      get clipboardText() {
        return rfb.viewOnly ? undefined : clipboardText;
      },
      sendNativePaste: options.nativeInput ? sendNativePaste : undefined,
      get rejectedPasteLimitKiB() {
        return !rfb.viewOnly && pasteTooLarge ? MAX_NATIVE_CLIPBOARD_BYTES / 1024 : undefined;
      },
      disconnect,
      disableInput,
      setPresented: (value) => {
        presented = value;
        if (retired || inputDisabled || !options.isCurrent()) {
          return false;
        }
        if (!presented && activePointers.size > 0) {
          return false;
        }
        if (!presented) {
          cancelCopy();
          clipboardText = undefined;
          pasteTooLarge = false;
          releaseHeldKeys();
        }
        rfb.resizeSession = false;
        rfb.viewOnly = !presented || options.viewOnly || !connected;
        applySizing();
        return true;
      },
      setSizingMode: (mode) => {
        sizingMode = mode;
        applySizing();
      },
      sendKeyboardEvent: (event) => {
        if (canInput()) {
          dispatchKeyboardEvent(cloneKeyboardEvent(event));
        }
      },
      sendText: (text) => {
        if (!canInput()) {
          return;
        }
        // Mobile IMEs can omit keydown/keyup. "Unidentified" asks noVNC's
        // keyboard owner to translate each inserted character and emit a
        // balanced press/release. Line breaks need Enter rather than Unicode LF.
        const normalizedText = text.replace(/\r\n?/g, "\n");
        for (const character of normalizedText) {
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
      sendBackspace: () => {
        if (canInput()) {
          rfb.sendKey(0xff08, "Backspace");
        }
      },
    };
  }
}
