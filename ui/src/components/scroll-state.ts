export type InlineScrollTarget = { getBoundingClientRect(): Pick<DOMRect, "left" | "right"> };

export function revealInlineInScrollRegion(
  region: Element,
  option: InlineScrollTarget,
  additionalTargets?: readonly InlineScrollTarget[],
): void {
  const bounds = region.getBoundingClientRect();
  const item = option.getBoundingClientRect();
  const style = getComputedStyle(region);
  const paddingLeft = Number.parseFloat(style.scrollPaddingLeft) || 0;
  const paddingRight = Number.parseFloat(style.scrollPaddingRight) || 0;
  if (additionalTargets?.length) {
    let { left, right } = item;
    for (const target of additionalTargets) {
      const rect = target.getBoundingClientRect();
      left = Math.min(left, rect.left);
      right = Math.max(right, rect.right);
    }
    const viewportLeft = bounds.left + region.clientLeft;
    const start = viewportLeft + paddingLeft;
    const end = viewportLeft + region.clientWidth - paddingRight;
    const offset = region.scrollLeft;
    const extent = region.scrollWidth - region.clientWidth;
    const rtl = style.direction === "rtl";
    const min = Math.ceil(Math.max(rtl ? -extent : 0, offset + right - end));
    const max = Math.floor(Math.min(rtl ? 0 : extent, offset + left - start));
    if (min <= max) {
      if (offset < min || offset > max) {
        region.scrollLeft = Math.max(min, Math.min(max, offset));
      }
      return;
    }
  }
  const start = bounds.left + paddingLeft;
  const end = bounds.right - paddingRight;
  if (item.left < start) {
    region.scrollLeft -= Math.ceil(start - item.left);
  } else if (item.right > end) {
    region.scrollLeft += Math.ceil(item.right - end);
  }
}

export function revealInScrollRegion(region: HTMLElement, option: Element | Range): void {
  const bounds = region.getBoundingClientRect();
  const row = option.getBoundingClientRect();
  const scale = bounds.height / region.offsetHeight;
  if (row.top < bounds.top) {
    region.scrollTop -= Math.ceil((bounds.top - row.top) / scale);
  } else if (row.bottom > bounds.bottom) {
    region.scrollTop += Math.ceil((row.bottom - bounds.bottom) / scale);
  }
}
