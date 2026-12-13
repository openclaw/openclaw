export function isMarkdownBlockParked(element: Element): boolean {
  return Boolean(element.closest(".chat-virtual-row[data-prepared-row]:not([data-preparing-row])"));
}
