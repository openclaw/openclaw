import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { expect } from "vitest";
import type { MockGatewayControls } from "../test-helpers/control-ui-e2e.ts";
import { twoFrames } from "./chat-presentation.test-support.ts";

export async function expectNoSavedSidebarRows(page: Page, sessionKey: string) {
  const entries = page.locator("openclaw-app-sidebar .sidebar-recent-session");
  const rows = await entries.evaluateAll((items) =>
    items.map((item) => ({
      key: item.getAttribute("data-session-key"),
      title: item.querySelector(".sidebar-recent-session__title-row")?.textContent?.trim(),
      badges: item.querySelectorAll(
        ".session-row-badge, .session-glyph__badge--unread, .session-unread-dot",
      ).length,
    })),
  );
  expect(rows).toEqual(rows.length ? [{ key: sessionKey, title: "New session", badges: 0 }] : []);
}

export async function expectChatAwaitingSignIn(page: Page, gateway: MockGatewayControls) {
  await page.locator(".chat-pane__connection-state").waitFor();
  await twoFrames(page);
  expect(await page.locator(".chat-thread .chat-virtual-row").count()).toBe(0);
  expect(await page.locator(".chat-queue__item").count()).toBe(0);
  expect(await getInitialHistoryRequests(gateway)).toHaveLength(0);
  expect(await gateway.getRequests("chat.history")).toHaveLength(0);
  expect(await gateway.getRequests("chat.send")).toHaveLength(0);
}

export async function getInitialHistoryRequests(gateway: MockGatewayControls, key?: string) {
  return (await gateway.getRequests()).flatMap((request) => {
    const params = asOptionalRecord(request.params);
    const requestedKey =
      request.method === "chat.startup"
        ? params?.sessionKey
        : request.method === "sessions.messages.subscribe" && params?.initialHistory
          ? params.key
          : undefined;
    if (typeof requestedKey !== "string" || (key !== undefined && requestedKey !== key)) {
      return [];
    }
    return [{ ...request, params: { ...params, key: requestedKey } }];
  });
}
