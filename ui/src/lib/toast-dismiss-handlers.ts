import type { JSX } from "@solidjs/web";

export function createToastDismissHandlers(props: {
  active?: boolean;
  onDismiss?: (reason: "dismiss") => void;
}): Pick<
  JSX.HTMLAttributes<HTMLDivElement>,
  "onKeyDown" | "onTouchStart" | "onTouchMove" | "onTouchEnd" | "onTouchCancel"
> {
  let swipeStart: Touch | undefined;
  return {
    onKeyDown: (event) => {
      if (event.key === "Escape" && props.onDismiss) {
        event.stopPropagation();
        props.onDismiss?.("dismiss");
      }
    },
    onTouchStart: (event) => {
      swipeStart = undefined;
      if (
        !props.onDismiss ||
        props.active === false ||
        event.touches.length !== 1 ||
        !(event.target instanceof Element) ||
        event.target.closest("a, button, input, select, textarea, summary")
      ) {
        return;
      }
      for (
        let element: Element | null = event.target;
        element && element !== event.currentTarget;
        element = element.parentElement
      ) {
        if (
          element.scrollHeight > element.clientHeight &&
          /^(auto|scroll)$/.test(getComputedStyle(element).overflowY)
        ) {
          return;
        }
      }
      swipeStart = event.touches[0];
    },
    onTouchMove: (event) => {
      const touch = event.touches[0];
      if (!swipeStart || !touch) {
        return;
      }
      if (event.touches.length !== 1 || !event.cancelable) {
        swipeStart = undefined;
        return;
      }
      const dy = touch.clientY - swipeStart.clientY;
      if (dy < -8 && -dy > Math.abs(touch.clientX - swipeStart.clientX)) {
        event.preventDefault();
      }
    },
    onTouchEnd: (event) => {
      const start = swipeStart;
      swipeStart = undefined;
      const end = event.changedTouches[0];
      if (!start || !end || end.identifier !== start.identifier || props.active === false) {
        return;
      }
      const dy = end.clientY - start.clientY;
      if (dy <= -40 && -dy > Math.abs(end.clientX - start.clientX)) {
        event.preventDefault();
        props.onDismiss?.("dismiss");
      }
    },
    onTouchCancel: () => {
      swipeStart = undefined;
    },
  };
}
