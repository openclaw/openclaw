import { buildControlUiFocusPath } from "@openclaw/session-url-contract";
import { isMobileBrowserPlatform } from "../../lib/browser-platform.ts";
import { openExternalUrlSafe, resolveSafeExternalUrl } from "../../lib/open-external-url.ts";

export function openDesktopFocus(basePath: string, source?: string | null, control = false): void {
  const focusPath = buildControlUiFocusPath({ kind: "desktop", source, control }, basePath);
  if (isMobileBrowserPlatform()) {
    // Mobile clients silently drop new-window requests: iOS Safari blocks popups and
    // the iOS app's WebView cancels target-less navigations. Navigate this tab instead;
    // the focus document returns through history.back().
    const safeUrl = resolveSafeExternalUrl(focusPath, window.location.href);
    if (safeUrl) {
      window.location.assign(safeUrl);
    }
    return;
  }
  openExternalUrlSafe(focusPath);
}
