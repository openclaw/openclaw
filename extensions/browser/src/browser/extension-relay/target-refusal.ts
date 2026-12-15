export type PageRefusal = { url: string; reason: string };

const PERMANENT_PAGE_REFUSALS = new Set([
  "The extensions gallery cannot be scripted.",
  "Cannot access a chrome:// URL",
  "Cannot access a chrome-extension:// URL of different extension",
  "Cannot attach to this target.",
]);

export function classifyPageRefusal(
  error: unknown,
  url: string,
  tabId: number,
): PageRefusal | undefined {
  return error instanceof Error &&
    (PERMANENT_PAGE_REFUSALS.has(error.message) ||
      error.message === `tab ${tabId} contains a restricted extension frame`)
    ? { url, reason: error.message }
    : undefined;
}

export function warnOnChangedPageRefusal(
  tab: { info: { tabId: number }; lastWarnedRefusal?: PageRefusal },
  refusal: PageRefusal,
  warn: (message: string) => void,
): void {
  const previous = tab.lastWarnedRefusal;
  if (previous?.url !== refusal.url || previous.reason !== refusal.reason) {
    warn(`Skipping tab ${tab.info.tabId} during target enumeration: ${refusal.reason}`);
    tab.lastWarnedRefusal = refusal;
  }
}
