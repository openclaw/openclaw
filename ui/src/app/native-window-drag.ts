import { isNativeMacWebChromeHost } from "./native-web-chrome.ts";
import { webKitHostWindow } from "./native-webkit-bridge.ts";

const INTERACTIVE_TARGET_SELECTOR =
  "a, button, input, select, textarea, [role='button'], [role='tab'], [role='menu'], [role^='menuitem'], [contenteditable]";

/**
 * mousedown handler for chrome-like rows (split pane headers): asks the native
 * desktop host to move the window, matching titlebar drag behavior. Presses on
 * interactive children keep their normal click handling.
 */
export function beginNativeWindowDrag(event: MouseEvent): void {
  // Synthetic events cannot force a drag: the host accepts only an actual
  // left-button gesture.
  if (event.button !== 0 || event.defaultPrevented) {
    return;
  }
  const path = event.composedPath();
  // A portaled panel can bubble to its header in Solid without a hit on the header.
  if (!event.currentTarget || !path.includes(event.currentTarget)) {
    return;
  }
  for (const target of path) {
    if (target instanceof Element && target.matches(INTERACTIVE_TARGET_SELECTOR)) {
      return;
    }
  }
  // Native desktop hosts install this handler before navigation; its absence
  // (plain browsers, other hosts) keeps default mouse behavior.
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
  // The native drag session owns the rest of the gesture; without this the
  // page still starts a text selection underneath the moving window.
  event.preventDefault();
}

/** The shell owns the continuous native titlebar, including gaps between its controls. */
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

/**
 * mousedown handler for scroll containers whose top padding doubles as
 * titlebar chrome (the chat thread's titlebar band): presses on the bare
 * container background inside that padding start a native window drag.
 * Content scrolled under the band hits its own elements, not the container,
 * so selection and clicks there keep default behavior.
 */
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
