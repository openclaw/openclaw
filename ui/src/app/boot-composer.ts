import { listen } from "../lib/reactive/listener.ts";
import type { BootRecord } from "./boot-record.ts";
import { registerControlUiReloadGuard } from "./document-reload-guard.ts";
import type { ApplicationGatewaySnapshot } from "./gateway.ts";

export function bootDraftAccount(
  snapshot: ApplicationGatewaySnapshot,
  record: BootRecord | null,
  writer: string | undefined,
) {
  const scope = !writer || writer === record?.profileId ? record?.recoveryScope : undefined;
  if (snapshot.phase !== "connected") {
    if (scope && !record?.confirmOnBoot && scope === snapshot.client?.offlineRecoveryScope) {
      return "unknown";
    }
    return "pending";
  }
  const profile = snapshot.selfUser?.id;
  if (writer && profile) {
    return writer === profile ? "matched" : "changed";
  }
  const client = snapshot.client;
  const live =
    snapshot.hello?.auth?.recoveryScope ?? (client?.recoveryScopeReady && client.recoveryScope);
  if (
    (writer && snapshot.selfUser === undefined && !snapshot.selfProfileFailed) ||
    (scope && !live && !client?.recoveryScopeReady)
  ) {
    return "pending";
  }
  return scope && live && live !== scope ? "changed" : "unknown";
}

type BootComposerDraft = {
  text: string;
  submit: boolean;
  focused: boolean;
  selection: readonly [start: number, end: number, direction: "forward" | "backward" | "none"];
  scroll: readonly [left: number, top: number];
};

const bootInput = () => globalThis.document?.getElementById?.("openclaw-boot-composer");

let element: HTMLTextAreaElement | null = null;
let pendingSession: string | undefined;
let enteredHere = false;
let preview: { textarea: HTMLTextAreaElement | null; release: () => void } | undefined;
let scroll: readonly [left: number, top: number] = [0, 0];
let stopReloadGuard: (() => void) | undefined;
const committedBootRegions = new Set<"sidebar" | "transcript">();

export function requireBootDraftReview(): void {
  element?.removeAttribute("data-submit-queued");
  element?.setAttribute("data-review-required", "");
}

function watchBootInput() {
  const input = bootInput();
  if (input && input instanceof HTMLTextAreaElement) {
    return listen(input, "beforeinput", () => {
      if (!input.value) {
        enteredHere = true;
        input.autocomplete = "off";
      }
    });
  }
  return undefined;
}

let stopInput = watchBootInput();

export function finishBootFrame(region?: "sidebar" | "transcript"): void {
  if (!region || committedBootRegions.add(region).size === 2) {
    document.documentElement.removeAttribute("data-openclaw-warm-frame");
  }
}

export function adoptBootComposer(applicationRoute: boolean): void {
  const candidate = bootInput();
  if (!(candidate instanceof HTMLTextAreaElement)) {
    return;
  }
  if (!applicationRoute || !document.documentElement.hasAttribute("data-openclaw-boot-chat")) {
    candidate.remove();
    return;
  }
  element = candidate;
  scroll = [candidate.scrollLeft, candidate.scrollTop];
  const current = () => preview?.textarea ?? candidate;
  const releaseGuard = registerControlUiReloadGuard(
    () => current().value.length === 0,
    () => current().focus({ preventScroll: true }),
  );
  const stopBeforeUnload = listen(window, "beforeunload", (event) => {
    if (current().value.length > 0) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
  const stopHistory = listen(globalThis, "popstate", retireBootComposer);
  stopReloadGuard = () => {
    releaseGuard();
    stopBeforeUnload();
    stopHistory();
  };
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

export function takeBootComposer(
  sessionKey?: string,
  pending = false,
  pendingPreview?: typeof preview,
): BootComposerDraft | null {
  const textarea = element;
  if (!textarea) {
    return null;
  }
  if (pendingSession && sessionKey && sessionKey !== pendingSession) {
    retireBootComposer();
    return null;
  }
  if (pending) {
    pendingSession = sessionKey;
    if (
      preview ||
      !pendingPreview ||
      (!enteredHere &&
        (!textarea.value || document.documentElement.hasAttribute("data-openclaw-boot-reload")))
    ) {
      return null;
    }
    preview = pendingPreview;
    if (preview.textarea) {
      preview.textarea.autocomplete = "off";
    }
  }
  const draft: BootComposerDraft = {
    text: textarea.value,
    submit: textarea.hasAttribute("data-submit-queued"),
    focused: textarea.hasAttribute("data-focused"),
    selection: [textarea.selectionStart, textarea.selectionEnd, textarea.selectionDirection],
    scroll: textarea.isConnected ? [textarea.scrollLeft, textarea.scrollTop] : scroll,
  };
  if (!pending) {
    retireBootComposer();
  }
  return draft;
}

export function retireBootComposer(): void {
  stopInput?.();
  stopInput = undefined;
  preview?.textarea?.removeAttribute("autocomplete");
  preview?.release();
  preview = undefined;
  stopReloadGuard?.();
  stopReloadGuard = undefined;
  (element ?? bootInput())?.remove();
  element = null;
  pendingSession = undefined;
  enteredHere = false;
  scroll = [0, 0];
}
