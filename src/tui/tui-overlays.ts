import type { Component, OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { BtwOverlay } from "./components/btw-overlay.js";
import { FilterableSelectList } from "./components/filterable-select-list.js";
import { QuestionPrompt } from "./components/question-prompt.js";
import { SearchableSelectList } from "./components/searchable-select-list.js";
import { SelectionCursor } from "./components/selection-cursor.js";

type OverlayHost = Pick<TUI, "showOverlay" | "hasOverlay" | "setFocus" | "setShowHardwareCursor">;

export function createOverlayHandlers(
  host: OverlayHost,
  fallbackFocus: () => Component,
  screenReaderBell?: () => void,
) {
  if (screenReaderBell) {
    host.setShowHardwareCursor(true);
  }
  const closeOverlay = (handle: OverlayHandle) => {
    handle.hide();
    if (!host.hasOverlay()) {
      host.setFocus(fallbackFocus());
    }
  };

  const openOverlay: OverlayHost["showOverlay"] = (component, options) => {
    if (!screenReaderBell) {
      return options ? host.showOverlay(component, options) : host.showOverlay(component);
    }
    screenReaderBell();
    if (component instanceof SearchableSelectList || component instanceof FilterableSelectList) {
      component.stableWindow = true;
    }
    const parked =
      component instanceof BtwOverlay || component instanceof QuestionPrompt
        ? component
        : new SelectionCursor(component);
    return host.showOverlay(parked, {
      ...options,
      width: "100%",
      offsetX: 0,
      margin: 0,
    });
  };
  return { openOverlay, closeOverlay };
}
