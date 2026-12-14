export function isIosBrowserPlatform(): boolean {
  const nav = globalThis.navigator;
  return (
    /iPad|iPhone|iPod/u.test(nav.userAgent) ||
    (nav.platform === "MacIntel" && nav.maxTouchPoints > 1)
  );
}

export function isAndroidBrowserPlatform(): boolean {
  return /Android/u.test(globalThis.navigator.userAgent);
}

export function isMobileBrowserPlatform(): boolean {
  return isIosBrowserPlatform() || isAndroidBrowserPlatform();
}

export function keepMobileReturnNative(event: KeyboardEvent): boolean {
  if (event.key !== "Enter" || !isMobileBrowserPlatform()) {
    return false;
  }
  event.stopPropagation();
  return true;
}
