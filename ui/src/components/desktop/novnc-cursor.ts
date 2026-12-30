/* eslint-disable no-underscore-dangle -- Exact noVNC 1.7.0 private instance names are the explicitly pinned adapter contract. */

import { listen } from "../../lib/reactive/listener.ts";

/** Private adapter for the exact @novnc/novnc 1.7.0 UI pin. Recheck core/util/cursor.js on upgrade. */
export type NoVncCursorHost = { _cursor: { _canvas: HTMLCanvasElement } };

/**
 * On touch-capable devices noVNC draws the remote pointer in a canvas under body,
 * which the browser hides while another element is fullscreen. The top layer shows
 * it without reparenting: noVNC's detach removes the canvas from body and throws
 * if it sits anywhere else.
 */
export function keepNoVncCursorAboveFullscreen(rfb: NoVncCursorHost, target: HTMLElement) {
  const canvas = rfb._cursor._canvas;
  const document = target.ownerDocument;
  const sync = () => {
    if (!canvas.isConnected || typeof canvas.showPopover !== "function") {
      return;
    }
    canvas.popover = null;
    if (document.fullscreenElement?.contains(target)) {
      Object.assign(canvas.style, {
        right: "auto",
        bottom: "auto",
        margin: "0",
        border: "0",
        padding: "0",
        background: "none",
      });
      canvas.popover = "manual";
      canvas.showPopover();
    }
  };
  sync();
  return listen(document, "fullscreenchange", sync);
}
