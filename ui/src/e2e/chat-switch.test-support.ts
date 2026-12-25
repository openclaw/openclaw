import type { Page } from "playwright";
import { controlUiSessionUrl, type installMockGateway } from "../test-helpers/control-ui-e2e.ts";

type MockGateway = Awaited<ReturnType<typeof installMockGateway>>;

/** Lists these chats in the sidebar, most recent first. */
export function listChats(gateway: MockGateway, keys: readonly string[]) {
  return gateway.setSessionsListResponse({
    sessions: keys.map((key, index) => ({
      key,
      kind: "direct",
      label: `Chat ${index + 1}`,
      updatedAt: keys.length - index,
    })),
  });
}

/** Switches the open page to another chat without reloading it. */
export async function showChat(page: Page, baseUrl: string, key: string) {
  const url = controlUiSessionUrl(baseUrl, key);
  await page.evaluate((target) => {
    history.pushState(null, "", target);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, url);
  await page.waitForURL(url);
}
