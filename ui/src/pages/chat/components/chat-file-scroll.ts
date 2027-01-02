import { listen } from "../../../lib/reactive/listener.ts";

export function observeFileScroll(
  scroll: HTMLElement,
  content: HTMLElement,
  initiallyEnabled: boolean,
) {
  let enabled = initiallyEnabled;
  const update = () => measureFileScroll(scroll, enabled)();
  const observer = new ResizeObserver(update);
  observer.observe(scroll);
  if (content !== scroll) {
    observer.observe(content);
  }
  const stopScroll = listen(scroll, "scroll", update, { passive: true });
  update();
  return {
    setEnabled(next: boolean) {
      if (next === enabled) {
        return;
      }
      enabled = next;
      update();
    },
    destroy() {
      observer.disconnect();
      stopScroll();
      scroll.classList.remove("sidebar-file-mobile__scroll");
      scroll.removeAttribute("data-fade-top");
      scroll.removeAttribute("data-fade-bottom");
      scroll.style.removeProperty("--mobile-file-scrollbar-width");
    },
  };
}

export function measureFileScroll(scroll: HTMLElement, enabled: boolean): () => void {
  if (!enabled) {
    if (
      !scroll.classList.contains("sidebar-file-mobile__scroll") &&
      !scroll.hasAttribute("data-fade-top") &&
      !scroll.hasAttribute("data-fade-bottom") &&
      !scroll.style.getPropertyValue("--mobile-file-scrollbar-width")
    ) {
      return () => {};
    }
    return () => {
      scroll.classList.remove("sidebar-file-mobile__scroll");
      scroll.removeAttribute("data-fade-top");
      scroll.removeAttribute("data-fade-bottom");
      scroll.style.removeProperty("--mobile-file-scrollbar-width");
    };
  }
  const atTop = scroll.scrollTop > 1;
  const atBottom = scroll.scrollTop + scroll.clientHeight < scroll.scrollHeight - 1;
  const scrollbarWidth = Math.max(0, scroll.offsetWidth - scroll.clientWidth);
  return () => {
    scroll.classList.add("sidebar-file-mobile__scroll");
    scroll.toggleAttribute("data-fade-top", atTop);
    scroll.toggleAttribute("data-fade-bottom", atBottom);
    scroll.style.setProperty("--mobile-file-scrollbar-width", String(scrollbarWidth) + "px");
  };
}
