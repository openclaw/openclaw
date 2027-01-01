import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { listen } from "../lib/reactive/listener.ts";
import type { prepareApplicationStartup } from "./bootstrap-connection.ts";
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
let ownerScope = "";
let ownerProfileId: string | null = null;
let ownerRecoveryScope: string | undefined;
let identifiedWriter = false;
let scroll: readonly [left: number, top: number] = [0, 0];
let stopHistory: (() => void) | undefined;
let stopReloadGuard: (() => void) | undefined;
const committedBootRegions = new Set<"sidebar" | "transcript">();

export function finishBootFrame(region?: "sidebar" | "transcript"): void {
  if (!region || committedBootRegions.add(region).size === 2) {
    document.documentElement.removeAttribute("data-openclaw-warm-frame");
  }
}

export function adoptBootComposer(initial: ReturnType<typeof prepareApplicationStartup>): void {
  const candidate = document.getElementById(BOOT_COMPOSER_ID);
  if (!(candidate instanceof HTMLTextAreaElement)) {
    return;
  }
  if ("releaseGuard" in candidate && typeof candidate.releaseGuard === "function") {
    candidate.releaseGuard();
  }
  if (
    !initial.startsApplicationRouter ||
    !document.documentElement.hasAttribute("data-openclaw-boot-chat")
  ) {
    candidate.remove();
    return;
  }
  const bootRecord = "bootInput" in candidate ? null : initial.bootRecord;
  ownerScope = gatewayCredentialScope(initial.settings.gatewayUrl);
  const profileId =
    ownerScope === initial.documentGatewayScope ? initial.embedded?.preferences?.profileId : null;
  identifiedWriter = Boolean(profileId);
  ownerProfileId = profileId ?? bootRecord?.profileId ?? null;
  ownerRecoveryScope = bootRecord?.recoveryScope;
  element = candidate;
  scroll = [candidate.scrollLeft, candidate.scrollTop];
  const trackFocus = () =>
    candidate.toggleAttribute("data-focused", document.activeElement === candidate);
  if (document.activeElement === candidate) {
    trackFocus();
  }
  listen(candidate, "focus", trackFocus);
  listen(candidate, "blur", () => setTimeout(() => candidate.isConnected && trackFocus(), 0));
  const canReload = () => candidate.value.length === 0;
  const releaseGuard = registerControlUiReloadGuard(canReload, () => {
    if (candidate.isConnected && !candidate.hidden) {
      candidate.focus({ preventScroll: true });
    }
  });
  const stopBeforeUnload = listen(window, "beforeunload", (event) => {
    if (!canReload()) {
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

export function bootCopyHint() {
  const hint = element?.nextElementSibling;
  return hint?.localName === "small" ? hint : null;
}

export function hasBootDraft() {
  return element && !element.hidden && (element.value || "bootInput" in element);
}

export function confirmBootComposer(
  profileId: string | null | undefined,
  gatewayUrl: string,
  recoveryScope?: string,
  profileFailed?: boolean,
) {
  if (!element) {
    return null;
  }
  bootCopyHint()?.remove();
  element.hidden = profileId === undefined;
  if (
    ownerScope !== gatewayCredentialScope(gatewayUrl) ||
    (profileId === undefined && profileFailed) ||
    (profileId !== undefined &&
      (ownerProfileId !== profileId ||
        (!profileId && (!ownerRecoveryScope || ownerRecoveryScope !== recoveryScope))))
  ) {
    retireBootComposer();
  }
  return element;
}

export function takeBootComposer(
  profileId: string | null,
  gatewayUrl: string,
  recoveryScope?: string,
): BootComposerDraft | null {
  const textarea = confirmBootComposer(profileId, gatewayUrl, recoveryScope);
  if (!textarea) {
    return null;
  }
  const draft: BootComposerDraft = {
    text: textarea.value,
    submit: textarea.hasAttribute("data-submit-queued") && identifiedWriter,
    focused: textarea.hasAttribute("data-focused"),
    selection: [textarea.selectionStart, textarea.selectionEnd, textarea.selectionDirection],
    scroll: textarea.isConnected ? [textarea.scrollLeft, textarea.scrollTop] : scroll,
  };
  retireBootComposer();
  return draft;
}

export function retireBootComposer(): void {
  bootCopyHint()?.remove();
  stopReloadGuard?.();
  stopReloadGuard = undefined;
  stopHistory?.();
  stopHistory = undefined;
  element?.remove();
  element = null;
  scroll = [0, 0];
}
