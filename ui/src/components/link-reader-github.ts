import { reserveExternalWindowForDeferredNavigation } from "../lib/open-external-url.ts";

const pending = new WeakMap<object, () => Document | null>();

export function reserveGitHubFallback(key: object, href: string, label: string) {
  let doc = reserveExternalWindowForDeferredNavigation()?.document ?? null;
  if (doc) {
    doc.title = label;
    const link = doc.createElement("a");
    link.href = href;
    link.rel = "noreferrer";
    link.textContent = href;
    doc.body.append(link);
  }
  const timeout = window.setTimeout(() => {
    doc?.defaultView?.close();
    doc = null;
  }, 15000);
  pending.set(key, () => {
    window.clearTimeout(timeout);
    pending.delete(key);
    return doc;
  });
}

export function takeGitHubFallback(key: object) {
  return pending.get(key)?.();
}
