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

const ROUTE_COMPOSER_NAME = "openclaw-route-composer";

type StartupTextarea = HTMLTextAreaElement & {
  bootInput?: boolean;
  releaseGuard?: () => void;
  writer?: string | false | null;
  scope?: string;
};
let element: StartupTextarea | null = null;
let restoredWriter: unknown;
let scroll: readonly [left: number, top: number] = [0, 0];
const committedBootRegions = new Set<"sidebar" | "transcript">();

export function finishBootFrame(region?: "sidebar" | "transcript"): void {
  if (!region || committedBootRegions.add(region).size === 2) {
    document.documentElement.removeAttribute("data-openclaw-warm-frame");
  }
}

export function adoptBootComposer(initial: ReturnType<typeof prepareApplicationStartup>): void {
  const candidate = document.querySelector<StartupTextarea>("textarea#openclaw-boot-composer");
  if (!candidate) {
    return;
  }
  candidate.releaseGuard?.();
  if (
    !initial.startsApplicationRouter ||
    !document.documentElement.hasAttribute("data-openclaw-boot-chat")
  ) {
    candidate.remove();
    return;
  }
  candidate.scope = gatewayCredentialScope(initial.settings.gatewayUrl);
  const local = candidate.scope === initial.documentGatewayScope;
  candidate.writer = local && initial.embedded?.preferences?.profileId;
  restoredWriter = local && !("bootInput" in candidate) && history.state?.composerWriter;
  if (restoredWriter && (!candidate.writer || candidate.writer === restoredWriter)) {
    candidate.name = ROUTE_COMPOSER_NAME;
    candidate.hidden = !candidate.writer;
  } else if (candidate.hidden) {
    candidate.value = "";
    candidate.hidden = false;
  }
  element = candidate;
  snapshotBootComposerScroll();
  const trackFocus = () =>
    candidate.toggleAttribute("data-focused", document.activeElement === candidate);
  if (document.activeElement === candidate) {
    trackFocus();
  }
  listen(candidate, "focus", trackFocus);
  listen(candidate, "blur", () => setTimeout(() => candidate.isConnected && trackFocus(), 0));
  const canReload = () => !candidate.value;
  const releaseGuard = registerControlUiReloadGuard(canReload, () => {
    if (candidate.hidden || !candidate.isConnected) {
      if (window.confirm("Discard the startup draft?")) {
        retireBootComposer();
      }
    } else {
      candidate.focus({ preventScroll: true });
    }
  });
  const stopBeforeUnload = listen(window, "beforeunload", (event) => {
    if (!canReload()) {
      if (candidate.writer && candidate.bootInput) {
        try {
          history.replaceState({ ...history.state, composerWriter: candidate.writer }, "");
          candidate.name = ROUTE_COMPOSER_NAME;
        } catch {}
      }
      event.preventDefault();
      event.returnValue = "";
    }
  });
  const stopHistory = listen(globalThis, "popstate", retireBootComposer);
  candidate.releaseGuard = () => {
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
  const pending = profileId === undefined;
  const viewer = profileId || (recoveryScope && `scope:${recoveryScope}`);
  if (
    element.scope !== gatewayCredentialScope(gatewayUrl) ||
    (pending
      ? profileFailed && !element.writer && (!restoredWriter || "bootInput" in element)
      : (element.writer ? profileId !== element.writer : "bootInput" in element) ||
        (element.value && element.bootInput !== true && (!viewer || viewer !== restoredWriter)))
  ) {
    retireBootComposer();
  } else if (!pending || (element.value && (element.writer || !element.bootInput))) {
    bootCopyHint()?.remove();
    element.hidden = pending;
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
  snapshotBootComposerScroll();
  const draft: BootComposerDraft = {
    text: textarea.value,
    submit: Boolean(textarea.writer) && textarea.hasAttribute("data-submit-queued"),
    focused: textarea.hasAttribute("data-focused"),
    selection: [textarea.selectionStart, textarea.selectionEnd, textarea.selectionDirection],
    scroll,
  };
  retireBootComposer();
  return draft;
}

export function retireBootComposer(): void {
  bootCopyHint()?.remove();
  element?.releaseGuard?.();
  element?.remove();
  element = null;
  scroll = [0, 0];
}
