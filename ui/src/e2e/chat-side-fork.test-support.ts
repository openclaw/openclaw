import type { Page } from "playwright";
import { expect } from "vitest";
import type { MockGatewayControls } from "../test-helpers/control-ui-e2e.ts";
import { openChatSidePanelType } from "./chat-side-panel.test-support.ts";

export const sideForkKey = "agent:main:side-fork";
export const sideForkResponse = { "sessions.create": { key: sideForkKey } };
export const visibleChats = (page: Page) => page.locator('openclaw-chat-pane[aria-hidden="false"]');
export const chatInputs = (page: Page) =>
  page.getByRole("textbox", { name: "Chat composer", exact: true });

export async function openSideFork(page: Page, gateway: MockGatewayControls) {
  const after = (await gateway.getRequests("sessions.create")).length;
  await openChatSidePanelType(page, "Side chat");
  const create = await gateway.waitForRequest("sessions.create", { after });
  expect(create.params).toMatchObject({
    fork: true,
    surface: "side-chat",
    parentSessionKey: expect.any(String),
  });
  expect(create.params).not.toHaveProperty("message");
  await expect.poll(() => chatInputs(page).count()).toBe(2);
  expect(await gateway.getRequests("sessions.companion.state")).toHaveLength(0);
  return chatInputs(page).last();
}
