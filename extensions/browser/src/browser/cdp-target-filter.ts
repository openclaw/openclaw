const BROWSER_INTERNAL_TARGET_URL_PREFIXES = [
  "chrome://",
  "chrome-untrusted://",
  "chrome-extension://",
  "devtools://",
  "edge://",
  "brave://",
  "vivaldi://",
  "opera://",
];

const OPERATOR_ONLY_CHROME_PAGE_HOSTS = new Set(["settings", "password-manager"]);

export function isOperatorOnlyBrowserPageUrl(url: string | null | undefined): boolean {
  const parsed = URL.parse(url?.trim().toLowerCase() ?? "");
  return parsed?.protocol === "chrome:" && OPERATOR_ONLY_CHROME_PAGE_HOSTS.has(parsed.hostname);
}

export type OperatorBrowserPagesOption = { includeOperatorPages?: boolean };

type BrowserTargetUrlLike = {
  url?: string | null;
  type?: string | null;
};

function isBrowserInternalTargetUrl(url: string | null | undefined): boolean {
  const normalized = url?.trim().toLowerCase() ?? "";
  return BROWSER_INTERNAL_TARGET_URL_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function isSelectableCdpBrowserTarget(
  target: BrowserTargetUrlLike,
  options?: OperatorBrowserPagesOption,
): boolean {
  return (
    target.type === "page" &&
    (!isBrowserInternalTargetUrl(target.url) ||
      (options?.includeOperatorPages === true && isOperatorOnlyBrowserPageUrl(target.url)))
  );
}
