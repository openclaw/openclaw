import { onCleanup } from "solid-js";

function scrollViewportRef(onUpdate: (element: HTMLElement) => void) {
  let dispose = () => {};
  onCleanup(() => dispose());
  return (element: Element | undefined) => {
    dispose();
    if (!(element instanceof HTMLElement)) {
      return;
    }
    const update = () => onUpdate(element);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
    // Ref runs before children commit. Observe their final sizes too:
    // async content can grow without resizing the scroll viewport itself.
    let frame = 0;
    const observeChildren = () => {
      update();
      observer?.disconnect();
      observer?.observe(element);
      for (const child of element.children) {
        observer?.observe(child);
      }
    };
    const childrenObserver = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(observeChildren);
    });
    childrenObserver.observe(element, { childList: true });
    frame = requestAnimationFrame(observeChildren);
    element.addEventListener("scroll", update, { passive: true });
    dispose = () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      childrenObserver.disconnect();
      element.removeEventListener("scroll", update);
    };
  };
}

export function workboardScrollFadeRef(onViewport?: (element: HTMLElement) => void) {
  return scrollViewportRef((element) => {
    onViewport?.(element);
    const overflow = getComputedStyle(element).overflowY;
    const maxScroll = element.scrollHeight - element.clientHeight;
    const scrollable = maxScroll > 1 && (overflow === "auto" || overflow === "scroll");
    const top = scrollable ? Math.max(0, element.scrollTop) : 0;
    const bottom = scrollable ? Math.max(0, maxScroll - element.scrollTop) : 0;
    const scrollbarWidth = element.offsetWidth - element.clientWidth;
    element.toggleAttribute("data-scrollable", scrollable);
    element.style.setProperty("--workboard-fade-top", `${Math.min(top, 24)}px`);
    element.style.setProperty("--workboard-fade-bottom", `${Math.min(bottom, 24)}px`);
    element.style.setProperty("--workboard-scrollbar-width", `${scrollbarWidth}px`);
  });
}

export function boardScrollEdgesRef() {
  return scrollViewportRef((element) => {
    const first = element.firstElementChild?.getBoundingClientRect();
    const last = element.lastElementChild?.getBoundingClientRect();
    const viewport = element.getBoundingClientRect();
    // Physical edges also work when RTL reverses scrollLeft's sign.
    element.parentElement?.toggleAttribute(
      "data-scroll-left",
      Boolean(first && last && Math.min(first.left, last.left) < viewport.left - 1),
    );
    element.parentElement?.toggleAttribute(
      "data-scroll-right",
      Boolean(first && last && Math.max(first.right, last.right) > viewport.right + 1),
    );
  });
}
