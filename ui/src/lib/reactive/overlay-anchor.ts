import { createEffect } from "solid-js";
import {
  createOverlayAnchor,
  type OverlayAnchorBinding,
  type OverlayPlacement,
} from "../../components/overlay-anchor.ts";
import { findOverlayParent, type Overlay } from "../../components/overlay-lifecycle.ts";
import { listen } from "./listener.ts";

type Placement = OverlayPlacement | (() => OverlayPlacement);
type AnchorTarget = { anchor?: HTMLElement; positionAnchor?: HTMLElement; placement?: Placement };

export function createAnchoredOverlay(
  overlay: Overlay,
  trigger: () => HTMLElement,
  target: () => AnchorTarget,
  options: {
    sameRoot?: boolean;
    anchored?: boolean;
    lazy?: boolean;
    paused?: () => boolean;
    parent?: Overlay;
  } = {},
) {
  let binding: OverlayAnchorBinding | undefined;
  let connected = false;
  const bindTrigger = (anchor: HTMLElement) => {
    overlay.bindTrigger(anchor);
    overlay.setParent(options.parent ?? findOverlayParent(anchor));
  };
  const update = (anchor: HTMLElement, placement?: Placement) =>
    binding?.update(anchor, typeof placement === "function" ? placement() : placement);
  createEffect(target, ({ anchor, positionAnchor, placement }) => {
    if (connected && !options.paused?.()) {
      const current = anchor ?? trigger();
      bindTrigger(current);
      update(positionAnchor ?? current, placement);
    }
  });
  return {
    update,
    connect() {
      const {
        anchor: initialAnchor,
        positionAnchor: initialPositionAnchor,
        placement: initialPlacement,
      } = target();
      const current = initialAnchor ?? trigger();
      bindTrigger(current);
      let stopShow: (() => void) | undefined;
      if (options.anchored !== false) {
        const bind = (anchor: HTMLElement, placement?: Placement) => {
          binding ??= createOverlayAnchor(overlay.surface, options);
          if (!options.paused?.()) {
            update(anchor, placement);
          }
        };
        if (options.lazy) {
          stopShow = listen(overlay.surface, "overlay-show", (event) => {
            if (event.target === overlay.surface && !event.defaultPrevented && !binding) {
              const { anchor, positionAnchor, placement } = target();
              bind(positionAnchor ?? anchor ?? trigger(), placement);
            }
          });
        } else {
          bind(initialPositionAnchor ?? current, initialPlacement);
        }
      }
      connected = true;
      return () => {
        connected = false;
        stopShow?.();
        binding?.dispose();
        binding = undefined;
      };
    },
  };
}
