import { registryFor } from "../components/overlay-registry.ts";
import { resolveTransientContainer } from "../components/transient-container.ts";

let clipboardWriteAttempt = 0;

export function beginClipboardCopy(): number {
  return ++clipboardWriteAttempt;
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
  document.addEventListener("copy", writeData, { capture: true });
  try {
    const copied = document.execCommand("copy");
    return copied && wroteData;
  } catch {
    return false;
  } finally {
    document.removeEventListener("copy", writeData, { capture: true });
  }
}

export async function copyToClipboard(
  text: string,
  shouldFallback?: () => boolean,
  onFailure?: () => void,
): Promise<boolean> {
  const attempt = beginClipboardCopy();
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
  if (attempt !== clipboardWriteAttempt || (shouldFallback && !shouldFallback())) {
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
