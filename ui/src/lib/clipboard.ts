import { registryFor } from "../components/overlay-registry.ts";
import { resolveTransientContainer } from "../components/transient-container.ts";
import { listen } from "./reactive/listener.ts";

let clipboardWriteAttempt = 0;

export function beginClipboardCopy(): () => boolean {
  const attempt = ++clipboardWriteAttempt;
  return () => attempt === clipboardWriteAttempt;
}

export function copySelection(data: { text: string; html: string }): boolean {
  beginClipboardCopy();
  let wroteData = false;
  const writeData = (event: ClipboardEvent) => {
    if (!event.clipboardData) {
      return;
    }
    event.clipboardData.setData("text/plain", data.text);
    event.clipboardData.setData("text/html", data.html);
    event.preventDefault();
    wroteData = true;
  };
  const stop = listen(document, "copy", writeData, { capture: true });
  try {
    const copied = document.execCommand("copy");
    return copied && wroteData;
  } catch {
    return false;
  } finally {
    stop();
  }
}

export function copyToClipboard(
  text: string,
  shouldFallback?: () => boolean,
  onFailure?: () => void,
): Promise<boolean> {
  const current = beginClipboardCopy();
  return writeClipboardText(text, () => current() && (shouldFallback?.() ?? true), onFailure);
}

export async function writeClipboardText(
  text: string,
  current: () => boolean,
  onFailure?: () => void,
): Promise<boolean> {
  if (!text) {
    return false;
  }
  const overlay =
    typeof document === "undefined"
      ? undefined
      : registryFor(document).stack.findLast(
          (entry) => entry.open && entry.contains(document.activeElement),
        );
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
  }
  if (!current()) {
    return false;
  }
  const copied = copyWithExecCommand(
    text,
    overlay?.open && overlay.surface.isConnected ? overlay.surface : undefined,
  );
  if (!copied) {
    onFailure?.();
  }
  return copied;
}

function copyWithExecCommand(text: string, overlaySurface?: HTMLElement): boolean {
  const textarea = document.createElement("textarea");
  const previouslyFocused =
    document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  const layers = [...(document.openClawModalLayers ?? [])].filter((modal) => modal.isConnected);
  const container = overlaySurface ?? resolveTransientContainer(layers.toReversed(), document);
  if (!container) {
    return false;
  }
  container.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (previouslyFocused?.isConnected) {
      const ownerDocument = textarea.ownerDocument;
      window.setTimeout(() => {
        const { activeElement, body } = ownerDocument;
        if (previouslyFocused.isConnected && (!activeElement || activeElement === body)) {
          previouslyFocused.focus({ preventScroll: true });
        }
      }, 0);
    }
  }
}
