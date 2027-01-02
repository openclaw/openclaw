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
const ROUTE_COMPOSER_NAME = "openclaw-route-composer";

type StartupTextarea = HTMLTextAreaElement & {
  bootInput?: boolean;
  guard?: EventListener;
  writer?: string | false | null;
  scope?: string;
};
let element: StartupTextarea | null = null;
let restoredWriter: unknown;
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
  const input: StartupTextarea = candidate;
  if (input.guard) {
    removeEventListener("beforeunload", input.guard);
  }
  const applicationRoute = initial.startsApplicationRouter;
  if (!applicationRoute || !document.documentElement.hasAttribute("data-openclaw-boot-chat")) {
    candidate.remove();
    return;
  }
  input.scope = gatewayCredentialScope(initial.settings.gatewayUrl);
  const local = input.scope === initial.documentGatewayScope;
  input.writer = local && initial.embedded?.preferences?.profileId;
  restoredWriter = local && !("bootInput" in input) && history.state?.composerWriter;
  if (restoredWriter && (!input.writer || input.writer === restoredWriter)) {
    input.name = ROUTE_COMPOSER_NAME;
    input.hidden = !input.writer;
  } else if (input.hidden) {
    input.value = "";
    input.hidden = false;
  }
  element = candidate;
  snapshotBootComposerScroll();
  const focus = () => input.toggleAttribute("data-focused", document.activeElement === input);
  if (document.activeElement === input) {
    focus();
  }
  listen(input, "focus", focus);
  listen(input, "blur", () => setTimeout(() => input.isConnected && focus(), 0));
  const releaseGuard = registerControlUiReloadGuard(
    () => candidate.value.length === 0,
    () => {
      if (input.isConnected && !input.hidden) {
        input.focus({ preventScroll: true });
      } else if (window.confirm("Discard the startup draft?")) {
        retireBootComposer();
      }
    },
  );
  const stopBeforeUnload = listen(window, "beforeunload", (event) => {
    if (candidate.value.length > 0) {
      if (input.writer && input.bootInput) {
        try {
          history.replaceState({ ...history.state, composerWriter: input.writer }, "");
          input.name = ROUTE_COMPOSER_NAME;
        } catch {}
      }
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

export const hasBootDraft = () =>
  element && !element.hidden && (element.value || "bootInput" in element);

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
      ? profileFailed && !element.writer && !(element.bootInput ?? restoredWriter)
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

export function takeBootComposer(profileId: string | null, url: string, scope?: string) {
  const textarea = confirmBootComposer(profileId, url, scope);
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
  stopReloadGuard?.();
  stopReloadGuard = undefined;
  stopHistory?.();
  stopHistory = undefined;
  element?.remove();
  element = null;
  scroll = [0, 0];
}
