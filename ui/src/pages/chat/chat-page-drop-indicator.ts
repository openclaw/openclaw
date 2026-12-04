import { createSignal, onSettled } from "solid-js";
import { formatComposerSessionLink } from "../../lib/chat/composer-session-link.ts";
import {
  focusComposerInput,
  readComposerEditor,
  selectComposerInput,
} from "../../lib/composer-input.ts";
import { listen } from "../../lib/reactive/listener.ts";
import {
  readSessionDragData,
  readSessionDragTitle,
  sessionDragActive,
} from "../../lib/sessions/drag.ts";
import type { ChatPaneElement } from "./chat-pane-elements.ts";
import {
  resolveSplitDropZone,
  splitDropIndicatorRect,
  type SplitDropRect,
  type SplitDropZone,
} from "./split-drop-zone.ts";

export type DropIndicator = {
  paneId: string;
  zone: SplitDropZone | { kind: "reference" };
  rect: SplitDropRect;
};

function resolveDropIndicator(
  container: HTMLElement | undefined,
  pane: ChatPaneElement,
  x: number,
  y: number,
  composer?: Element,
): DropIndicator | null {
  const paneId = pane.paneId ?? pane.dataset.unboundPaneId;
  if (!paneId || !container) {
    return null;
  }
  const bounds = (composer ?? pane).getBoundingClientRect();
  const zone = composer ? { kind: "reference" as const } : resolveSplitDropZone(bounds, x, y);
  const indicatorRect = zone.kind === "reference" ? bounds : splitDropIndicatorRect(bounds, zone);
  const containerRect = container.getBoundingClientRect();
  return {
    paneId,
    zone,
    rect: {
      left: indicatorRect.left - containerRect.left,
      top: indicatorRect.top - containerRect.top,
      width: indicatorRect.width,
      height: indicatorRect.height,
    },
  };
}

export function createChatPageDropIndicator(
  host: HTMLElement,
  options: {
    basePath: () => string;
    sessionSplitAvailable: () => boolean;
    narrow: () => boolean;
    applySessionDrop: (sessionKey: string, paneId: string, zone: SplitDropZone) => void;
  },
) {
  const [indicator, setIndicator] = createSignal<DropIndicator | null>(null);
  let container: HTMLElement | undefined;
  let dragDepth = 0;
  let dragFrame = 0;
  let pendingDragOver: { pane: ChatPaneElement; x: number; y: number; composer?: Element } | null =
    null;

  // The composer owns session drops before the native field or rich editor inserts text/plain.
  // Other targets keep their own bubbling handlers (including dashboard widgets and pane splits).
  function composerDrag(event: DragEvent) {
    if (!sessionDragActive(event.dataTransfer) || !(event.target instanceof Element)) {
      return;
    }
    const composer = event.target.closest(".agent-chat__input--chat");
    const pane = composer?.closest<ChatPaneElement>("openclaw-chat-pane");
    const input = pane?.composerElement;
    if (!pane || !composer || !input || !composer.contains(input)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const editable = !input.disabled && !input.readOnly;
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = editable ? "copy" : "none";
    }
    if (event.type === "dragover" && editable) {
      preview(pane, event, composer);
      return;
    }
    clear();
    const key = readSessionDragData(event.dataTransfer);
    if (event.type !== "drop" || !editable || !key) {
      return;
    }
    // Append the address, never the transcript. Reading it still uses normal session-tool access.
    const end = input.value.length;
    const title = readSessionDragTitle(event.dataTransfer);
    const reference = title ? formatComposerSessionLink(title, key, options.basePath()) : key;
    const text = `${/\S$/u.test(input.value) ? " " : ""}${reference} `;
    focusComposerInput(input, { preventScroll: true });
    const editor = readComposerEditor(input);
    if (editor) {
      editor.replace(text, end, end);
    } else {
      selectComposerInput(input, end, end);
      if (!input.ownerDocument.execCommand("insertText", false, text)) {
        input.setRangeText(text, end, end, "end");
        input.dispatchEvent(
          new InputEvent("input", { bubbles: true, inputType: "insertFromDrop", data: text }),
        );
      }
    }
  }

  const handleDragEnter = (event: DragEvent) => {
    if (!sessionDragActive(event.dataTransfer)) {
      return;
    }
    dragDepth += 1;
  };

  const handleDragOver = (event: DragEvent) => {
    if (!sessionDragActive(event.dataTransfer)) {
      return;
    }
    if (!options.sessionSplitAvailable()) {
      clear();
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "copy";
    }
    const target = event.target instanceof Element ? event.target : null;
    const pane = target?.closest<ChatPaneElement>("openclaw-chat-pane, [data-unbound-pane-id]");
    if (!pane || !host.contains(pane)) {
      clear();
      return;
    }
    preview(pane, event);
  };

  function preview(pane: ChatPaneElement, event: DragEvent, composer?: Element) {
    pendingDragOver = { pane, x: event.clientX, y: event.clientY, composer };
    if (dragFrame) {
      return;
    }
    dragFrame = window.requestAnimationFrame(() => {
      dragFrame = 0;
      const pending = pendingDragOver;
      pendingDragOver = null;
      if (!pending || (!pending.composer && options.narrow()) || !host.isConnected) {
        return;
      }
      const next = resolveDropIndicator(
        container,
        pending.pane,
        pending.x,
        pending.y,
        pending.composer,
      );
      if (!next) {
        clear();
        return;
      }
      setIndicator((current) =>
        current?.paneId === next.paneId &&
        current.zone.kind === next.zone.kind &&
        (next.zone.kind !== "edge" ||
          (current.zone.kind === "edge" && current.zone.edge === next.zone.edge))
          ? current
          : next,
      );
    });
  }

  const handleDragLeave = (event: DragEvent) => {
    if (!sessionDragActive(event.dataTransfer)) {
      return;
    }
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      clear();
    }
  };

  const handleDrop = (event: DragEvent) => {
    if (!options.sessionSplitAvailable() || !sessionDragActive(event.dataTransfer)) {
      return;
    }
    event.preventDefault();
    const sessionKey = readSessionDragData(event.dataTransfer);
    const target = event.target instanceof Element ? event.target : null;
    const pane = target?.closest<ChatPaneElement>("openclaw-chat-pane, [data-unbound-pane-id]");
    clear();
    const paneId = pane?.paneId ?? pane?.dataset.unboundPaneId;
    if (sessionKey && pane && paneId && host.contains(pane)) {
      options.applySessionDrop(
        sessionKey,
        paneId,
        resolveSplitDropZone(pane.getBoundingClientRect(), event.clientX, event.clientY),
      );
    }
  };

  const clear = () => {
    dragDepth = 0;
    pendingDragOver = null;
    if (dragFrame) {
      window.cancelAnimationFrame(dragFrame);
      dragFrame = 0;
    }
    setIndicator(null);
  };

  onSettled(() => {
    const stop = [
      listen(host, "dragover", composerDrag, true),
      listen(host, "drop", composerDrag, true),
      listen(host, "dragenter", { handleEvent: handleDragEnter }),
      listen(host, "dragover", { handleEvent: handleDragOver }),
      listen(host, "dragleave", { handleEvent: handleDragLeave }),
      listen(host, "drop", { handleEvent: handleDrop }),
      listen(window, "dragend", clear),
    ];
    return () => {
      stop.forEach((release) => release());
      pendingDragOver = null;
      if (dragFrame) {
        window.cancelAnimationFrame(dragFrame);
      }
    };
  });
  return {
    indicator,
    clear,
    containerRef: (element: HTMLElement) => {
      container = element;
    },
  };
}
