import { isRecord } from "@openclaw/normalization-core/record-coerce";

export const NATIVE_HISTORY_STATE_EVENT = "openclaw:native-history-state";

export type NativeHistoryState = {
  canGoBack: boolean;
  canGoForward: boolean;
};

type NativeWebChromeWindow = Window & {
  __OPENCLAW_NATIVE_EMBED__?: unknown;
  __OPENCLAW_NATIVE_WEB_CHROME__?: boolean;
  __OPENCLAW_NATIVE_HISTORY__?: NativeHistoryState;
};

if (typeof window !== "undefined") {
  window.dispatchEvent(new Event("openclaw:native-window-chrome-available"));
}

export function isNativeWebChromeHost(): boolean {
  return (window as NativeWebChromeWindow)["__OPENCLAW_NATIVE_WEB_CHROME__"] === true;
}

export function isNativeMacWebChromeHost(): boolean {
  return (
    isNativeWebChromeHost() &&
    document.documentElement.classList.contains("openclaw-native-macos") &&
    !isNativeEmbedHost()
  );
}

export function nativeEmbedHost(): {
  platform: "ios" | "macos" | "android";
  formFactor: "phone" | "pad" | "desktop";
  surface?: "conversation";
} | null {
  // SAFETY: the host adds this optional document-start value; its shape is validated below.
  const host = (window as NativeWebChromeWindow)["__OPENCLAW_NATIVE_EMBED__"];
  if (!isRecord(host)) {
    return null;
  }
  const { platform, formFactor, surface } = host;
  return (platform === "ios" || platform === "macos" || platform === "android") &&
    (formFactor === "phone" || formFactor === "pad" || formFactor === "desktop") &&
    (surface === undefined || surface === "conversation")
    ? { platform, formFactor, ...(surface ? { surface } : {}) }
    : null;
}

let nativeControlHost = false;

export function setNativeControlHost(value: boolean): void {
  nativeControlHost = value;
}

export function isAndroidWebViewHost(): boolean {
  if (typeof navigator === "undefined") {
    return false;
  }
  return /WebView|;\s*wv\)|Version\/4\.0/u.test(navigator.userAgent ?? "");
}

export function isNativeMobileHost(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  const embed = nativeEmbedHost();
  if (embed) {
    return embed.platform === "ios" || embed.platform === "android";
  }
  return (
    nativeControlHost &&
    (/Android|iPhone|iPad|iPod/u.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1))
  );
}

export function isNativeAndroidHost(): boolean {
  return (
    isNativeMobileHost() &&
    (nativeEmbedHost()?.platform === "android" || /Android/u.test(navigator.userAgent))
  );
}

export function isNativeEmbedHost(): boolean {
  return nativeEmbedHost() !== null;
}

export function readNativeHistoryState(): NativeHistoryState {
  const state = (window as NativeWebChromeWindow)["__OPENCLAW_NATIVE_HISTORY__"];
  return state && typeof state.canGoBack === "boolean" && typeof state.canGoForward === "boolean"
    ? state
    : { canGoBack: false, canGoForward: false };
}
