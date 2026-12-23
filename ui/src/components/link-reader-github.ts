import { reserveExternalWindowForDeferredNavigation } from "../lib/open-external-url.ts";

export type GitHubFallback = {
  close: () => void;
  open: () => void;
};

const pending = new WeakMap<object, () => GitHubFallback>();

export function reserveGitHubFallback(key: object, href: string) {
  const tab = reserveExternalWindowForDeferredNavigation();
  const doc = tab?.document;
  const link = (doc ?? document).createElement("a");
  link.href = href;
  link.rel = "noopener noreferrer";
  link.dataset.linkReaderExternal = "";
  link.textContent = href;
  if (doc) {
    doc.title = "GitHub";
    doc.body.append(link);
  } else {
    link.target = "_blank";
  }
  const ownsTab = () => tab && !tab.closed && doc?.defaultView === tab && link.isConnected;
  const fallback = {
    close() {
      if (ownsTab()) {
        tab?.close();
      }
    },
    open() {
      if (ownsTab()) {
        link.click();
      } else if (!tab) {
        document.body.append(link);
        link.click();
        link.remove();
      }
    },
  };
  const timeout = window.setTimeout(() => {
    pending.delete(key);
    fallback.close();
  }, 15000);
  pending.set(key, () => {
    window.clearTimeout(timeout);
    pending.delete(key);
    return fallback;
  });
}

export function takeGitHubFallback(key: object) {
  return pending.get(key)?.();
}
