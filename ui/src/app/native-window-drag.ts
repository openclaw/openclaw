import { isNativeMacWebChromeHost } from "./native-web-chrome.ts";
import { webKitHostWindow } from "./native-webkit-bridge.ts";

const INTERACTIVE_TARGET_SELECTOR =
  "a, button, input, select, textarea, [role='button'], [role='tab'], [role='menu'], [role^='menuitem'], [contenteditable]";

export function beginNativeWindowDrag(event: MouseEvent): void {
  if (event.button !== 0 || event.defaultPrevented) {
    return;
  }
  const path = event.composedPath();
  if (!event.currentTarget || !path.includes(event.currentTarget)) {
    return;
  }
  for (const target of path) {
    if (target instanceof Element && target.matches(INTERACTIVE_TARGET_SELECTOR)) {
      return;
    }
  }
  const handler = webKitHostWindow()?.webkit?.messageHandlers?.openclawWindowDrag;
  const post = handler?.postMessage.bind(handler);
  if (!post) {
    return;
  }
  try {
    post({ type: "window-drag" });
  } catch {
    return;
  }
  event.preventDefault();
}

export function beginNativeWindowDragFromTitlebar(event: MouseEvent): void {
  const shell = event.currentTarget;
  if (
    !isNativeMacWebChromeHost() ||
    !(shell instanceof HTMLElement) ||
    shell.classList.contains("shell--mobile-nav")
  ) {
    return;
  }
  const height = Number.parseFloat(
    getComputedStyle(shell).getPropertyValue("--openclaw-native-titlebar-height"),
  );
  const y = event.clientY - shell.getBoundingClientRect().top;
  if (y >= 0 && y < height) {
    beginNativeWindowDrag(event);
  }
}

export function beginNativeWindowDragFromTopInset(event: MouseEvent): void {
  if (event.target !== event.currentTarget || !(event.currentTarget instanceof HTMLElement)) {
    return;
  }
  const inset = Number.parseFloat(getComputedStyle(event.currentTarget).paddingTop);
  if (!Number.isFinite(inset) || event.offsetY > inset) {
    return;
  }
  beginNativeWindowDrag(event);
}
