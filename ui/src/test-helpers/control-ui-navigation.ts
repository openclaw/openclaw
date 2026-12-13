import type { Locator, Page } from "playwright";

export function navigationDrawerToggle(page: Page): Locator {
  return page
    .locator("openclaw-app-topbar, openclaw-chat-page, openclaw-new-session-page")
    .getByRole("button", { name: /^(Expand|Collapse) sidebar$/, includeHidden: true })
    .filter({ visible: true })
    .first();
}
