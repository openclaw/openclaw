import { occludeNativeBrowserSurface } from "../lib/native-overlay-occlusion.ts";
import { observeMenuSpacing } from "./menu-spacing.ts";

const connectedSurfaces = new Set<HTMLElement>();

export function hasMenuSurface(document: Document): boolean {
  for (const surface of connectedSurfaces) {
    if (surface.ownerDocument === document) {
      return true;
    }
  }
  return false;
}

export function promoteToPopoverTopLayer(element: HTMLElement, surfaces: () => Iterable<Element>) {
  occludeNativeBrowserSurface(element, surfaces);
  element.setAttribute("popover", "manual");
  element.showPopover();
}

class MenuSurface extends HTMLElement {
  private disconnectSpacing?: () => void;

  connectedCallback() {
    connectedSurfaces.add(this);
    this.disconnectSpacing = observeMenuSpacing(this);
    promoteToPopoverTopLayer(this, () => this.children);
  }

  disconnectedCallback() {
    this.disconnectSpacing?.();
    this.disconnectSpacing = undefined;
    connectedSurfaces.delete(this);
  }
}

if (!customElements.get("openclaw-menu-surface")) {
  customElements.define("openclaw-menu-surface", MenuSurface);
}

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-menu-surface": MenuSurface;
  }
}
