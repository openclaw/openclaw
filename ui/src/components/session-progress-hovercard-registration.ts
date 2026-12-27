import { listen } from "../lib/reactive/listener.ts";
import {
  hovercardBootstrapIntentActive,
  LazyHovercardBootstrap,
  type HovercardBootstrapTrigger,
} from "./lazy-hovercard-registration.ts";
import {
  installSessionTitleRegistrar,
  sessionProgressHoverTargetFromEvent,
} from "./session-progress-hovercard-target.ts";
import type { SessionProgressHovercardProvider } from "./session-progress-hovercard.runtime.tsx";

const HOVERCARD_TAG = "openclaw-session-progress-hovercard-provider";

const bootstrap = new LazyHovercardBootstrap<SessionProgressHovercardProvider>({
  tag: HOVERCARD_TAG,
  load: async () => {
    await import("./session-progress-hovercard.runtime.tsx");
    return customElements.get(HOVERCARD_TAG)!;
  },
});

installSessionTitleRegistrar((target, label, display) => {
  let active = true;
  let release: (() => void) | undefined;
  const provider = bootstrap.providerFor(target);
  if (provider) {
    void bootstrap
      .define()
      .then(async () => {
        await provider.updateComplete;
        if (active && target.isConnected && bootstrap.providerFor(target) === provider) {
          release = provider.registerSessionTitleTarget(target, label, display);
        }
      })
      .catch(() => undefined);
  }
  return () => {
    active = false;
    release?.();
  };
});

const sidebarSession = (event: Event) => {
  const target = sessionProgressHoverTargetFromEvent(event);
  return target?.matches(".sidebar-recent-session") ? target.dataset.sessionKey : undefined;
};
let pressed: string | undefined;
const stopPress = listen(
  document,
  "pointerdown",
  (event) => (pressed = sidebarSession(event)),
  true,
);

async function activateHovercard(event: Event, trigger: HovercardBootstrapTrigger): Promise<void> {
  const session = sidebarSession(event);
  const eventTarget = event.target;
  if (
    session !== pressed ||
    (trigger === "focus" &&
      eventTarget instanceof Element &&
      eventTarget.matches(":focus-visible"))
  ) {
    pressed = undefined;
  }
  if (pressed) {
    return;
  }
  if (trigger === "pointer" && !globalThis.matchMedia?.("(hover: hover)").matches) {
    return;
  }
  const target = sessionProgressHoverTargetFromEvent(event);
  if (!target || !bootstrap.providerFor(target)) {
    return;
  }
  await bootstrap.define();
  stopPress();
  if (
    (session && session === pressed) ||
    !(eventTarget instanceof EventTarget) ||
    !target.isConnected ||
    !hovercardBootstrapIntentActive(target, trigger, true)
  ) {
    return;
  }
  eventTarget.dispatchEvent(
    new Event(trigger === "pointer" ? "pointerover" : "focusin", {
      bubbles: true,
      composed: true,
    }),
  );
}

bootstrap.install((event, trigger) => activateHovercard(event, trigger).catch(() => undefined));
