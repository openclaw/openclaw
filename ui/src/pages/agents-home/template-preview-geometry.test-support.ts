// Playwright evaluates these on the rendered elements, in the browser's document.
export function hasDistinctSurfaceFill(bar: Element) {
  const fill = getComputedStyle(bar).backgroundColor;
  let parent = bar.parentElement;
  while (parent && getComputedStyle(parent).backgroundColor === "rgba(0, 0, 0, 0)") {
    parent = parent.parentElement;
  }
  return parent !== null && fill !== getComputedStyle(parent).backgroundColor;
}

export function isFinalDescriptionLineReachable(element: Element) {
  const body = element.closest(".template-preview__body");
  if (!body) {
    return false;
  }
  element.scrollIntoView({ block: "end" });
  const range = document.createRange();
  range.selectNodeContents(element);
  const last = [...range.getClientRects()].at(-1)!;
  const bounds = body.getBoundingClientRect();
  return last.top >= bounds.top - 1 && last.bottom <= bounds.bottom + 1;
}
