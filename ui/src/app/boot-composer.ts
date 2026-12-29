import { listen } from "../lib/reactive/listener.ts";
import type { BootRecord } from "./boot-record.ts";
import { registerControlUiReloadGuard } from "./document-reload-guard.ts";
import type { ApplicationGatewaySnapshot } from "./gateway.ts";

export function bootDraftAccount(
  snapshot: ApplicationGatewaySnapshot,
  record: BootRecord | null,
  viewer: string | undefined,
) {
  const profileId = viewer || record?.profileId;
  const recoveryScope = !viewer || viewer === record?.profileId ? record?.recoveryScope : undefined;
  if (!profileId && !recoveryScope) {
    return "unknown";
  }
  if (snapshot.phase !== "connected") {
    return recoveryScope &&
      !record?.proxy &&
      !element?.hasAttribute("data-submit-queued") &&
      recoveryScope === snapshot.client?.offlineRecoveryScope
      ? "cached"
      : "pending";
  }
  const profile = snapshot.selfUser?.id;
  const scope =
    snapshot.hello?.auth?.recoveryScope ??
    (snapshot.client?.recoveryScopeReady ? snapshot.client.recoveryScope : undefined);
  if (profileId && profile) {
    return profileId === profile ? "matched" : "changed";
  }
  if (
    (recoveryScope && !scope && !snapshot.client?.recoveryScopeReady) ||
    (profileId && snapshot.selfUser === undefined && !snapshot.selfProfileFailed)
  ) {
    return "pending";
  }
  return recoveryScope && scope && recoveryScope !== scope ? "changed" : "unknown";
}

type BootComposerDraft = {
  previous?: string;
  text: string;
  submit: boolean;
  focused: boolean;
  selection: readonly [start: number, end: number, direction: "forward" | "backward" | "none"];
  scroll: readonly [left: number, top: number];
};

const BOOT_COMPOSER_ID = "openclaw-boot-composer";

let element: HTMLTextAreaElement | null = null;
let previous: string | undefined;
let handBack: (() => void) | undefined;
let scroll: readonly [left: number, top: number] = [0, 0];
let stopHistory: (() => void) | undefined;
let stopReloadGuard: (() => void) | undefined;
const committedBootRegions = new Set<"sidebar" | "transcript">();

export function finishBootFrame(region?: "sidebar" | "transcript"): void {
  if (!region || committedBootRegions.add(region).size === 2) {
    document.documentElement.removeAttribute("data-openclaw-warm-frame");
  }
}

export function adoptBootComposer(
  applicationRoute: boolean,
  candidate = document.getElementById(BOOT_COMPOSER_ID),
): void {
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

export function updateBootComposer(snapshot: ApplicationGatewaySnapshot): void {
  if (!handBack) {
    return;
  }
  if (
    snapshot.lastErrorPairing ||
    snapshot.phase === "connected" ||
    snapshot.phase === "stopped" ||
    snapshot.lastErrorAuthReason
  ) {
    const restore = handBack;
    retireBootComposer();
    if (snapshot.lastErrorPairing && !snapshot.lastErrorAuthReason) {
      restore();
    }
  }
}

export function bootComposerElement(): HTMLTextAreaElement | null {
  snapshotBootComposerScroll();
  return element;
}

export function hasBootDraft(): boolean {
  return Boolean(element?.value);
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
  reclaim?: (field: HTMLTextAreaElement) => boolean,
): BootComposerDraft | null {
  const textarea = element;
  if (!textarea) {
    return null;
  }
  const draft: BootComposerDraft = {
    text: textarea.value,
    previous,
    submit: textarea.hasAttribute("data-submit-queued"),
    focused: textarea.hasAttribute("data-focused"),
    selection: [textarea.selectionStart, textarea.selectionEnd, textarea.selectionDirection],
    scroll: textarea.isConnected ? [textarea.scrollLeft, textarea.scrollTop] : scroll,
  };
  retireBootComposer();
  if (reclaim && draft.text) {
    handBack = () => {
      if (reclaim(textarea)) {
        adoptBootComposer(true, textarea);
        previous = textarea.value;
      }
    };
    stopHistory = listen(globalThis, "popstate", retireBootComposer);
  }
  return draft;
}

export function retireBootComposer(): void {
  handBack = undefined;
  previous = undefined;
  stopReloadGuard?.();
  stopReloadGuard = undefined;
  stopHistory?.();
  stopHistory = undefined;
  (element ?? globalThis.document?.getElementById?.(BOOT_COMPOSER_ID))?.remove();
  element = null;
  scroll = [0, 0];
}
