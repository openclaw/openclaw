export function isScrollIntentKey(key: string): boolean {
  return ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " ", "Tab"].includes(key);
}

export function resolveScrollBehavior(behavior: ScrollBehavior = "smooth"): ScrollBehavior {
  return behavior === "smooth" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ? "auto"
    : behavior;
}
