import { anchorFromNavigationEvent } from "../lib/navigation-click.ts";
import {
  hovercardBootstrapIntentActive,
  LazyHovercardBootstrap,
  type HovercardBootstrapTrigger,
} from "./lazy-hovercard-registration.ts";
import { linkPreviewModifiers } from "./link-reader-hovercard-modifiers.ts";
import type { LinkReaderHovercardProvider } from "./link-reader-hovercard.ts";
import {
  LINK_READER_HOVERCARD_PROVIDER_TAG,
  resolveHoverPreviewTarget,
} from "./link-reader-target.ts";

export const HOVER_PREVIEW_UNAVAILABLE_EVENT = "link-reader-hover-preview-unavailable";
let runtimeLoadFailed = false;

export const linkReaderHovercardBootstrap = new LazyHovercardBootstrap<LinkReaderHovercardProvider>(
  {
    tag: LINK_READER_HOVERCARD_PROVIDER_TAG,
    load: async () => {
      try {
        const provider = (await import("./link-reader-hovercard.ts")).LinkReaderHovercardProvider;
        runtimeLoadFailed = false;
        return provider;
      } catch (error) {
        runtimeLoadFailed = true;
        throw error;
      }
    },
  },
);

function hoverTargetForAnchor(anchor: HTMLAnchorElement) {
  const owner = linkReaderHovercardBootstrap.providerFor(anchor);
  return owner ? resolveHoverPreviewTarget(anchor, owner) : null;
}

export function ownsHoverPreview(anchor: HTMLAnchorElement): boolean {
  const target = hoverTargetForAnchor(anchor);
  return Boolean(
    target &&
    (customElements.get(LINK_READER_HOVERCARD_PROVIDER_TAG) ||
      (target.reader && !runtimeLoadFailed)),
  );
}

async function activateHovercard(event: Event, trigger: HovercardBootstrapTrigger): Promise<void> {
  if (
    linkPreviewModifiers.suppressed ||
    (trigger === "pointer" && event instanceof PointerEvent && event.pointerType === "touch")
  ) {
    return;
  }
  const anchor = anchorFromNavigationEvent(event);
  const target = anchor ? hoverTargetForAnchor(anchor) : null;
  if (target && !target.reader && trigger === "focus" && !anchor?.matches(":focus-visible")) {
    return;
  }
  if (!anchor || !target) {
    return;
  }
  const triggerTarget = event.composedPath()[0];
  const startedAt = performance.now();
  try {
    await linkReaderHovercardBootstrap.define();
  } catch {
    if (anchor.isConnected && hovercardBootstrapIntentActive(anchor, trigger)) {
      (triggerTarget instanceof Element ? triggerTarget : anchor).dispatchEvent(
        new CustomEvent(HOVER_PREVIEW_UNAVAILABLE_EVENT, {
          bubbles: true,
          composed: true,
          detail: trigger,
        }),
      );
    }
    return;
  }
  const provider = linkReaderHovercardBootstrap.providerFor(anchor);
  await provider?.updateComplete;
  if (anchor.isConnected && provider?.isConnected) {
    provider.resumeHover(anchor, target, trigger, startedAt);
  }
}

linkReaderHovercardBootstrap.install(activateHovercard);
