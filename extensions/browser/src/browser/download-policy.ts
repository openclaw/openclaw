import type { Browser } from "playwright-core";
import { normalizeCdpUrl } from "./pw-session-state.js";

// Hard download-deny for a profile, enforced at the CDP transport, independent
// of any container layout or managed Chrome policy.
//
// When the browser plugin attaches to a CDP endpoint, Playwright installs
// `Browser.setDownloadBehavior { behavior: "allowAndName", downloadPath: <artifactsDir> }`
// for the default context. That DevTools download delegate replaces the Chrome
// delegate where a managed policy such as `DownloadRestrictions: 3` lives, so
// the policy alone does NOT block plugin-driven downloads (finding N-3).
//
// Profiles that must never write downloads to the host mark their CDP endpoint
// here; every fresh connection then re-asserts `Browser.setDownloadBehavior
// { behavior: "deny" }`, which overrides Playwright's per-context "allowAndName".
const downloadDenyByCdpUrl = new Set<string>();
const enforcedBrowsers = new WeakSet<Browser>();

/** Record whether the profile at this CDP endpoint must hard-deny downloads. */
export function setDownloadDenyForCdpUrl(cdpUrl: string, deny: boolean): void {
  const key = normalizeCdpUrl(cdpUrl);
  if (!key) {
    return;
  }
  if (deny) {
    downloadDenyByCdpUrl.add(key);
  } else {
    downloadDenyByCdpUrl.delete(key);
  }
}

export function isDownloadDenyEnabledForCdpUrl(cdpUrl: string): boolean {
  const key = normalizeCdpUrl(cdpUrl);
  return key ? downloadDenyByCdpUrl.has(key) : false;
}

/** Drop all registrations; used by tests and profile reconciliation. */
export function clearDownloadDenyRegistry(): void {
  downloadDenyByCdpUrl.clear();
}

/**
 * Force Chrome's download behavior to "deny" for the default context of this
 * browser. Fails closed: a browser that cannot accept the command must not keep
 * a connection that would silently allow downloads.
 */
export async function enforceDownloadDeny(browser: Browser): Promise<void> {
  const session = await browser.newBrowserCDPSession();
  try {
    await session.send("Browser.setDownloadBehavior", { behavior: "deny" });
  } finally {
    await session.detach().catch(() => {});
  }
}

/**
 * Idempotent per-browser wrapper: the deny is asserted at most once per
 * connection, even when the cached connection is reused by later operations.
 */
export async function ensureDownloadDeny(browser: Browser): Promise<void> {
  if (enforcedBrowsers.has(browser)) {
    return;
  }
  await enforceDownloadDeny(browser);
  enforcedBrowsers.add(browser);
}
