import { readStoredComposerRecord } from "../lib/chat/control-ui-database.runtime.ts";
import { listen } from "../lib/reactive/listener.ts";
import { registerControlUiReloadGuard } from "./document-reload-guard.ts";

type BootComposerDraft = {
  text: string;
  submit: boolean;
  focused: boolean;
  selection: readonly [start: number, end: number, direction: "forward" | "backward" | "none"];
  scroll: readonly [left: number, top: number];
};

const BOOT_COMPOSER_ID = "openclaw-boot-composer";

let element: HTMLTextAreaElement | null = null;
let scroll: readonly [left: number, top: number] = [0, 0];
let stopHistory: (() => void) | undefined;
let stopReloadGuard: (() => void) | undefined;
const committedBootRegions = new Set<"sidebar" | "transcript">();

let bootDraftRead: { key: string; record: Promise<unknown> } | undefined;

export function prewarmBootDraft(key: string) {
  bootDraftRead = { key, record: readStoredComposerRecord(key).catch(() => undefined) };
}

export function takeBootDraftRead(key: string) {
  if (bootDraftRead?.key !== key) {
    return undefined;
  }
  const { record } = bootDraftRead;
  bootDraftRead = undefined;
  return record;
}

export function finishBootFrame(region?: "sidebar" | "transcript"): void {
  if (!region || committedBootRegions.add(region).size === 2) {
    document.documentElement.removeAttribute("data-openclaw-warm-frame");
  }
}

export function adoptBootComposer(applicationRoute: boolean): void {
  const candidate = document.getElementById(BOOT_COMPOSER_ID);
  if (!(candidate instanceof HTMLTextAreaElement)) {
    return;
  }
  if (!applicationRoute || !document.documentElement.hasAttribute("data-openclaw-boot-chat")) {
    candidate.remove();
    return;
  }
  element = candidate;
  scroll = [candidate.scrollLeft, candidate.scrollTop];
  const releaseGuard = registerControlUiReloadGuard(
    () => candidate.value.length === 0,
    () => candidate.focus({ preventScroll: true }),
  );
  const stopBeforeUnload = listen(window, "beforeunload", (event) => {
    if (candidate.value.length > 0) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
  stopReloadGuard = () => {
    releaseGuard();
    stopBeforeUnload();
  };
  stopHistory = listen(globalThis, "popstate", retireBootComposer);
}

export function bootComposerElement(): HTMLTextAreaElement | null {
  snapshotBootComposerScroll();
  return element;
}

export function snapshotBootComposerScroll(): void {
  if (element?.isConnected) {
    scroll = [element.scrollLeft, element.scrollTop];
  }
}

export function settleBootComposer(): void {
  if (
    element?.isConnected &&
    element.hasAttribute("data-focused") &&
    document.activeElement !== element
  ) {
    element.focus({ preventScroll: true });
    [element.scrollLeft, element.scrollTop] = scroll;
  }
}

export function takeBootComposer(): BootComposerDraft | null {
  const textarea = element;
  if (!textarea) {
    return null;
  }
  const draft: BootComposerDraft = {
    text: textarea.value,
    submit: textarea.hasAttribute("data-submit-queued"),
    focused: textarea.hasAttribute("data-focused"),
    selection: [textarea.selectionStart, textarea.selectionEnd, textarea.selectionDirection],
    scroll: textarea.isConnected ? [textarea.scrollLeft, textarea.scrollTop] : scroll,
  };
  retireBootComposer();
  return draft;
}

export function retireBootComposer(): void {
  bootDraftRead = undefined;
  stopReloadGuard?.();
  stopReloadGuard = undefined;
  stopHistory?.();
  stopHistory = undefined;
  element?.remove();
  element = null;
  scroll = [0, 0];
}
