import type { GhosttyTerminalController } from "@openclaw/libterminal/browser";
import { disposeTerminalController } from "./terminal-controller-lifecycle.ts";
import {
  forceTerminalRender,
  TERMINAL_OUTPUT_ENCODER,
  type TerminalPanelSessionTab,
} from "./terminal-panel-session-types.ts";
import { terminalTheme } from "./terminal-theme.ts";

function activeElementFor(host: HTMLElement): Element | null {
  const root = host.getRootNode();
  return root instanceof ShadowRoot
    ? (root.activeElement ?? document.activeElement)
    : document.activeElement;
}

function focusIfConnected(target: Element | null): void {
  if (target instanceof HTMLElement && target.isConnected) {
    target.focus();
  }
}

export async function replaceTerminalController(
  target: {
    controller: GhosttyTerminalController;
    host: HTMLDivElement;
  },
  createController: (
    parent: HTMLElement,
    options?: { readOnly?: boolean },
  ) => Promise<GhosttyTerminalController>,
  replay: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) {
    return false;
  }

  const previousController = target.controller;
  const previousHost = target.host;
  const previouslyFocused = activeElementFor(previousHost);
  const previousTerminalOwnedFocus = previousHost.contains(previouslyFocused);
  // SAFETY: cloneNode preserves the element type of the HTMLDivElement host.
  const replacementHost = previousHost.cloneNode() as HTMLDivElement;
  replacementHost.style.display = "block";
  replacementHost.style.visibility = "hidden";
  replacementHost.inert = true;
  previousHost.before(replacementHost);

  let replacement: GhosttyTerminalController | undefined;
  const disposeUnpublishedReplacement = () => {
    if (replacementHost.contains(activeElementFor(replacementHost))) {
      focusIfConnected(previouslyFocused);
    }
    if (replacement) {
      disposeTerminalController(replacement, replacementHost);
    } else {
      replacementHost.remove();
    }
  };
  try {
    replacement = await createController(replacementHost, { readOnly: true });
    if (signal.aborted) {
      disposeUnpublishedReplacement();
      return false;
    }
    if (replay) {
      replacement.write(TERMINAL_OUTPUT_ENCODER.encode(replay));
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    if (signal.aborted) {
      disposeUnpublishedReplacement();
      return false;
    }
  } catch (error) {
    disposeUnpublishedReplacement();
    throw error;
  }

  const currentlyFocused = activeElementFor(previousHost);
  let focusTarget: Element | null = null;
  if (previousHost.contains(currentlyFocused)) {
    focusTarget = replacementHost;
  } else if (replacementHost.contains(currentlyFocused)) {
    focusTarget = previousTerminalOwnedFocus ? replacementHost : previouslyFocused;
  }
  replacementHost.inert = false;
  replacement.setReadOnly(previousController.readOnly);
  replacementHost.style.display = previousHost.style.display;
  replacementHost.style.visibility = previousHost.style.visibility;
  target.controller = replacement;
  target.host = replacementHost;
  disposeTerminalController(previousController, previousHost);
  focusIfConnected(focusTarget);
  return true;
}

export function repaintTerminalSession(tab: TerminalPanelSessionTab | undefined): void {
  if (tab) {
    tab.controller.fit();
    forceTerminalRender(tab.controller);
  }
}

export async function focusTerminalSession(
  tab: TerminalPanelSessionTab | undefined,
  rendered: Promise<unknown>,
  focus = true,
): Promise<void> {
  await rendered;
  repaintTerminalSession(tab);
  if (tab && focus) {
    tab.controller.terminal.focus();
  }
}

export function updateTerminalSessionTheme(
  tabs: readonly TerminalPanelSessionTab[],
  themeMode: "dark" | "light",
): void {
  let theme: ReturnType<typeof terminalTheme> | undefined;
  for (const tab of tabs) {
    const term = tab.controller.terminal;
    if (term.renderer && term.wasmTerm) {
      term.renderer.setTheme((theme ??= terminalTheme(themeMode)));
      forceTerminalRender(tab.controller);
    }
  }
}

export function reattachTerminalSessionHosts(
  tabs: readonly TerminalPanelSessionTab[],
  activeId: string | null,
  viewport: Element | null,
): void {
  if (!viewport) {
    return;
  }
  const activeTab = tabs.find((tab) => tab.id === activeId);
  const activeHostDetached = activeTab?.host.parentElement !== viewport;
  for (const tab of tabs) {
    if (tab.host.parentElement !== viewport) {
      viewport.append(tab.host);
    }
  }
  if (activeTab && activeHostDetached) {
    activeTab.controller.fit();
    forceTerminalRender(activeTab.controller);
  }
}
