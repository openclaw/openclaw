import { listen } from "../lib/reactive/listener.ts";
import type { BootRecord } from "./boot-record.ts";
import { registerControlUiReloadGuard } from "./document-reload-guard.ts";
import type { ApplicationGatewaySnapshot } from "./gateway.ts";

export function bootDraftAccount(
  snapshot: ApplicationGatewaySnapshot,
  record: BootRecord | null,
  viewer: string | undefined,
) {
  const writer = viewer || record?.profileId;
  const scope = !viewer || viewer === record?.profileId ? record?.recoveryScope : undefined;
  if (snapshot.phase !== "connected") {
    if (
      scope &&
      !record?.confirmOnBoot &&
      scope === snapshot.client?.offlineRecoveryScope &&
      !element?.hasAttribute("data-submit-queued")
    ) {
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

const BOOT_COMPOSER_ID = "openclaw-boot-composer";

let element: HTMLTextAreaElement | null = null;
let pendingSession: string | undefined;
let scroll: readonly [left: number, top: number] = [0, 0];
let stopHistory: (() => void) | undefined;
let stopReloadGuard: (() => void) | undefined;
const committedBootRegions = new Set<"sidebar" | "transcript">();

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

export function takeBootComposer(sessionKey?: string, pending = false): BootComposerDraft | null {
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
  stopReloadGuard?.();
  stopReloadGuard = undefined;
  stopHistory?.();
  stopHistory = undefined;
  (element ?? globalThis.document?.getElementById?.(BOOT_COMPOSER_ID))?.remove();
  element = null;
  pendingSession = undefined;
  scroll = [0, 0];
}
