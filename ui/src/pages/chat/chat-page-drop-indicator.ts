import { createSignal, onSettled } from "solid-js";
import { formatComposerSessionLink } from "../../lib/chat/composer-session-link.ts";
import { focusComposerInput, readComposerEditor } from "../../lib/composer-input.ts";
import { cancelLayout, scheduleLayout } from "../../lib/layout-frame.ts";
import { listen } from "../../lib/reactive/listener.ts";
import {
  readSessionDragData,
  readSessionDragTitle,
  sessionDragActive,
} from "../../lib/sessions/drag.ts";
import type { ChatPaneElement } from "./chat-pane-elements.ts";
import { resolveSplitDropZone, type SplitDropZone } from "./split-drop-zone.ts";

export type DropIndicator = {
  pane: ChatPaneElement;
  paneId: string;
  composer?: Element | null;
  x: number;
  y: number;
};

export function createChatPageDropIndicator(
  host: HTMLElement,
  options: {
    basePath: () => string;
    sessionSplitAvailable: () => boolean;
    applySessionDrop: (sessionKey: string, paneId: string, zone: SplitDropZone) => void;
  },
) {
  const [indicator, setIndicator] = createSignal<DropIndicator | null>(null);
  let dragDepth = 0;

  // Admit the composer in capture before a native/rich field inserts text/plain;
  // pane splitting stays in bubble so nested widgets can claim their own drops.
  function drag(event: DragEvent, capture = false) {
    const transfer = event.dataTransfer;
    if (!transfer || !sessionDragActive(transfer)) {
      return;
    }
    const over = event.type === "dragover";
    const target = event.target instanceof Element ? event.target : null;
    const pane = target?.closest<ChatPaneElement>("openclaw-chat-pane, [data-unbound-pane-id]");
    const composer = capture ? target?.closest(".agent-chat__input--chat") : undefined;
    const input = capture ? pane?.composerElement : undefined;
    if (capture) {
      if (!input || !composer?.contains(input)) {
        return;
      }
      event.stopPropagation();
    } else if (!options.sessionSplitAvailable()) {
      if (over) {
        clear();
      }
      return;
    }
    event.preventDefault();
    const editable = !input?.disabled && !input?.readOnly;
    if (over || capture) {
      transfer.dropEffect = editable ? "copy" : "none";
    }
    if (pane && host.contains(pane) && editable) {
      const paneId = pane.paneId ?? pane.dataset.unboundPaneId;
      if (over && paneId) {
        preview({ pane, paneId, x: event.clientX, y: event.clientY, composer });
        return;
      }
      clear();
      const key = !over && readSessionDragData(transfer);
      if (key && input) {
        appendReference(input, key, transfer);
      } else if (key && paneId) {
        options.applySessionDrop(
          key,
          paneId,
          resolveSplitDropZone(pane.getBoundingClientRect(), event.clientX, event.clientY),
        );
      }
    } else {
      clear();
    }
  }

  function appendReference(input: HTMLTextAreaElement, key: string, transfer: DataTransfer) {
    // Append the address, never the transcript. Reading it still uses normal session-tool access.
    const end = input.value.length;
    const title = readSessionDragTitle(transfer);
    const reference = title ? formatComposerSessionLink(title, key, options.basePath()) : key;
    const text = `${/\S$/u.test(input.value) ? " " : ""}${reference} `;
    focusComposerInput(input, { preventScroll: true });
    const editor = readComposerEditor(input);
    if (editor) {
      editor.replace(text, end, end);
    } else {
      input.setSelectionRange(end, end);
      if (!input.ownerDocument.execCommand("insertText", false, text)) {
        input.setRangeText(text, end, end, "end");
        input.dispatchEvent(
          new InputEvent("input", { bubbles: true, inputType: "insertFromDrop", data: text }),
        );
      }
    }
  }

  function preview(target: DropIndicator) {
    // The page shares the layout frame with the chat. The newest target wins.
    scheduleLayout(setIndicator, () => () => {
      if (host.isConnected && (target.composer || options.sessionSplitAvailable())) {
        setIndicator(target);
      }
    });
  }

  const depth = (event: DragEvent) => {
    if (!sessionDragActive(event.dataTransfer)) {
      return;
    }
    dragDepth += event.type === "dragenter" ? 1 : -1;
    if (dragDepth <= 0) {
      clear();
    }
  };

  const clear = () => {
    dragDepth = 0;
    cancelLayout(setIndicator);
    setIndicator(null);
  };

  onSettled(() => {
    const composerDrag = (event: DragEvent) => drag(event, true);
    const stop = [
      listen(host, "dragover", composerDrag, true),
      listen(host, "drop", composerDrag, true),
      listen(host, "dragenter", depth),
      listen(host, "dragover", drag),
      listen(host, "dragleave", depth),
      listen(host, "drop", drag),
      listen(window, "dragend", clear),
    ];
    return () => {
      stop.forEach((release) => release());
      clear();
    };
  });
  return { indicator, clear };
}
