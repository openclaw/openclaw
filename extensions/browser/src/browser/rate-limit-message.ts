import { parseRetryAfterHeaderSeconds } from "openclaw/plugin-sdk/retry-runtime";

function isBrowserbaseUrl(url: string): boolean {
  if (!/^https?:\/\//i.test(url.trim())) {
    return false;
  }
  const host = URL.parse(url)?.hostname.trim().toLowerCase() ?? "";
  return host === "browserbase.com" || host.endsWith(".browserbase.com");
}

export function resolveBrowserRateLimitMessage(url: string, retryAfter?: string | null): string {
  const browserbase = isBrowserbaseUrl(url);
  const limit = browserbase
    ? "Browserbase rate limit reached (max concurrent sessions)."
    : "Browser service rate limit reached.";
  const seconds = parseRetryAfterHeaderSeconds(retryAfter);
  if (seconds !== undefined) {
    return `${limit} Wait at least ${Math.ceil(seconds)} seconds before another browser request.`;
  }
  return browserbase
    ? `${limit} Wait for a free session or upgrade your plan.`
    : `${limit} Wait for capacity before another browser request.`;
}
