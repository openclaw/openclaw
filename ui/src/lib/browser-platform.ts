/** Best-effort iOS hint, including iPad's desktop-mode identity; not a capability probe. */
export function isIosBrowserPlatform(): boolean {
  const nav = globalThis.navigator;
  return (
    /iPad|iPhone|iPod/u.test(nav.userAgent) ||
    (nav.platform === "MacIntel" && nav.maxTouchPoints > 1)
  );
}

/** Whether the composer should keep room for iPadOS's floating keyboard accessory. */
export function needsIpadKeyboardAccessoryClearance(): boolean {
  const nav = globalThis.navigator;
  if (/iPad/u.test(nav.userAgent)) {
    return true;
  }
  if (!isIosBrowserPlatform() || /iPhone|iPod/u.test(nav.userAgent)) {
    return false;
  }
  // Desktop-site mode can hide an iPhone's UA. Require both phone-sized screen
  // metrics and phone pixel density before dropping clearance. The viewport
  // alone also gets narrow on iPad, and changes as the keyboard opens.
  const shortSide = Math.min(screen.width, screen.height);
  return !(shortSide > 0 && shortSide <= 480 && devicePixelRatio >= 3);
}

export function isAndroidBrowserPlatform(): boolean {
  return /Android/u.test(globalThis.navigator.userAgent);
}

/**
 * Mobile composers keep Return for editing, including tablets with hardware keyboards.
 * Android browsers masking as Linux desktops are indistinguishable from touch PCs;
 * do not use touch or viewport heuristics that would change desktop shortcuts.
 */
export function isMobileBrowserPlatform(): boolean {
  return isIosBrowserPlatform() || isAndroidBrowserPlatform();
}

/** Keep native mobile editing, without allowing ancestor shortcuts to submit Return. */
export function keepMobileReturnNative(event: KeyboardEvent): boolean {
  if (event.key !== "Enter" || !isMobileBrowserPlatform()) {
    return false;
  }
  event.stopPropagation();
  return true;
}
