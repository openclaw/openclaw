export function composedParent(element: Element): Element | null {
  const root = element.getRootNode();
  return (
    element.assignedSlot ?? element.parentElement ?? (root instanceof ShadowRoot ? root.host : null)
  );
}

export function composedAncestors(start: Node | null): Node[] {
  const ancestors: Node[] = [];
  for (let node = start; node;) {
    ancestors.push(node);
    node =
      node instanceof Element && node.assignedSlot
        ? node.assignedSlot
        : node instanceof ShadowRoot
          ? node.host
          : node.parentNode;
  }
  return ancestors;
}

export function shouldHandleNavigationClick(event: MouseEvent): boolean {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

export function handleNavigationClick(event: MouseEvent, navigate: () => void): void {
  if (!shouldHandleNavigationClick(event)) {
    return;
  }
  event.preventDefault();
  navigate();
}

export function anchorFromNavigationEvent(event: Event): HTMLAnchorElement | null {
  return (
    event.composedPath().find((target) => target instanceof HTMLAnchorElement) ??
    (event.target instanceof Element ? event.target.closest("a") : null)
  );
}

export function externalHttpLinkFromEvent(
  event: Event,
): { anchor: HTMLAnchorElement; url: URL } | null {
  const anchor = anchorFromNavigationEvent(event);
  if (!anchor || anchor.hasAttribute("download") || anchor.hasAttribute("data-file-path")) {
    return null;
  }
  const url = URL.parse(anchor.href, window.location.href);
  return url &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.origin !== window.location.origin
    ? { anchor, url }
    : null;
}
