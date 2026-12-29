import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { expect } from "vitest";
import type { MockGatewayControls } from "../test-helpers/control-ui-e2e.ts";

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

export async function waitForUnconfirmedChat(page: Page, gateway: MockGatewayControls) {
  await gateway.waitForRequest("connect");
  await page.locator(".connect-splash").waitFor();
  expect(await page.locator(".chat-pane-cache__pane--active").count()).toBe(0);
  expect(await getInitialHistoryRequests(gateway)).toHaveLength(0);
}

export async function confirmAccountWithHistoryPending(
  page: Page,
  gateway: MockGatewayControls,
  key: string,
) {
  await waitForUnconfirmedChat(page, gateway);
  expect(await gateway.getRequests("connect")).toHaveLength(1);
  await gateway.deferNext("chat.startup");
  await gateway.resolveDeferred("connect");
  await expect.poll(() => getInitialHistoryRequests(gateway, key)).toHaveLength(1);
}
