import type { Page } from "playwright";
import { expect } from "vitest";
import type { MockGatewayControls } from "../test-helpers/control-ui-e2e.ts";
import { openChatSidePanelType } from "./chat-side-panel.test-support.ts";

export const sideForkKey = "agent:main:side-fork";
export const sideForkResponse = { "sessions.create": { key: sideForkKey } };
export const visibleChats = (page: Page) => page.locator('openclaw-chat-pane[aria-hidden="false"]');
export const chatInputs = (page: Page) =>
  page.getByRole("textbox", { name: "Chat composer", exact: true });
export const sideDraftPane = (page: Page) => page.locator("openclaw-pending-session-create");

export async function openSideDraft(
  page: Page,
  open = () => openChatSidePanelType(page, "Side chat"),
) {
  await open();
  const draft = sideDraftPane(page).getByRole("textbox", { name: "Chat composer", exact: true });
  await expect.poll(() => draft.evaluate((el) => el === document.activeElement)).toBe(true);
  return draft;
}

export async function openSideFork(
  page: Page,
  gateway: MockGatewayControls,
  options: { message?: string; open?: () => Promise<void> } = {},
) {
  const message = options.message ?? "Side question";
  const after = (await gateway.getRequests("sessions.create")).length;
  const draft = await openSideDraft(page, options.open);
  expect(await gateway.getRequests("sessions.create")).toHaveLength(after);
  await draft.fill(message);
  await draft.press("Enter");
  const create = await gateway.waitForRequest("sessions.create", { after });
  expect(create.params).toMatchObject({
    fork: true,
    surface: "side-chat",
    parentSessionKey: expect.any(String),
    message,
  });
  await expect.poll(() => sideDraftPane(page).count()).toBe(0);
  await expect.poll(() => chatInputs(page).count()).toBe(2);
  expect(await gateway.getRequests("sessions.create")).toHaveLength(after + 1);
  return chatInputs(page).last();
}
