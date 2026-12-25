// Search terms stay in this tab's memory and are consumed only by the matching destination.
let pending: { href: string; query: string; timer: ReturnType<typeof setTimeout> } | undefined;

export function rememberMessageSearchPassage(href: string, query: string): void {
  if (pending) {
    clearTimeout(pending.timer);
  }
  const normalized = query.trim();
  if (!normalized) {
    pending = undefined;
    return;
  }
  const timer = setTimeout(() => {
    pending = undefined;
  }, 30_000);
  pending = { href: new URL(href, window.location.href).href, query: normalized, timer };
}

export function takeMessageSearchPassage(href: string): string | undefined {
  if (!pending) {
    return undefined;
  }
  const { query, timer, href: expected } = pending;
  clearTimeout(timer);
  pending = undefined;
  return expected === href ? query : undefined;
}
