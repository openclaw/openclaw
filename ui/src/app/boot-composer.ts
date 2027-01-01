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
let recovery: AbortController | undefined;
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
  if (
    !initial.startsApplicationRouter ||
    !document.documentElement.hasAttribute("data-openclaw-boot-chat")
  ) {
    candidate.remove();
    return;
  }
  const typedBeforeAdoption = candidate.value !== "" && "bootInput" in candidate;
  const bootRecord = typedBeforeAdoption ? null : initial.bootRecord;
  ownerScope = gatewayCredentialScope(initial.settings.gatewayUrl);
  const profileId =
    ownerScope === initial.documentGatewayScope ? initial.embedded?.preferences?.profileId : null;
  identifiedWriter = Boolean(profileId);
  ownerProfileId = profileId ?? bootRecord?.profileId ?? null;
  ownerRecoveryScope = bootRecord?.recoveryScope;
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

export function takeBootComposer(
  profileId: string | null,
  gatewayUrl: string,
  recoveryScope?: string,
  recover?: (text: string, signal: AbortSignal) => void,
): BootComposerDraft | null {
  const textarea = element;
  if (!textarea) {
    return null;
  }
  const sameGateway = ownerScope === gatewayCredentialScope(gatewayUrl);
  if (
    ownerProfileId !== profileId ||
    !sameGateway ||
    (!profileId && (!ownerRecoveryScope || ownerRecoveryScope !== recoveryScope))
  ) {
    if (
      sameGateway &&
      !identifiedWriter &&
      recover &&
      textarea.value &&
      "bootInput" in textarea &&
      textarea.bootInput === textarea.value
    ) {
      textarea.remove();
      element = null;
      recovery = new AbortController();
      recover(textarea.value, recovery.signal);
    } else {
      retireBootComposer();
    }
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
  recovery?.abort();
  recovery = undefined;
  stopReloadGuard?.();
  stopReloadGuard = undefined;
  stopHistory?.();
  stopHistory = undefined;
  element?.remove();
  element = null;
  scroll = [0, 0];
}
