import { expect, it } from "vitest";
import type { MockGatewayRequest } from "../test-helpers/control-ui-e2e.ts";
import {
  controlUiSessionPath,
  controlUiSessionUrl,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow as sessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { chatInputs, visibleChats } from "./chat-side-fork.test-support.ts";
import { openChatSidePanelType } from "./chat-side-panel.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { sessionsListResponse } from "./session-management.test-support.ts";

function requestedKey(request: MockGatewayRequest): string {
  const params = request.params;
  if (
    !params ||
    typeof params !== "object" ||
    !("key" in params) ||
    typeof params.key !== "string"
  ) {
    throw new Error("sessions.create did not include a session key");
  }
  return params.key;
}

const suite = createControlUiE2eSuite({ name: "Side chat pending pane" });
const pendingPane = "openclaw-pending-session-create";

suite.define(() => {
  it("opens an empty side chat without forking and forks with the first message", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const parent = chatInputs(page).first();
      await parent.fill("Keep this draft");
      await openChatSidePanelType(page, "Side chat");
      const pending = page.locator(pendingPane);
      await pending.getByText("Side chat", { exact: true }).first().waitFor();
      const side = pending.getByRole("textbox", { name: "Chat composer", exact: true });
      await expect.poll(() => side.evaluate((el) => el === document.activeElement)).toBe(true);
      expect(await pending.locator(".chat-working-indicator").count()).toBe(0);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);

      await gateway.deferNext("sessions.create");
      await side.fill("What changed?");
      await side.press("Enter");
      const create = await gateway.waitForRequest("sessions.create");
      const key = requestedKey(create);
      expect(create.params).toMatchObject({
        fork: true,
        surface: "side-chat",
        message: "What changed?",
        key: expect.stringMatching(/^agent:main:dashboard:/),
      });
      await pending.getByText("What changed?", { exact: true }).waitFor();
      await pending.locator(".chat-working-indicator").waitFor();
      expect(await parent.inputValue()).toBe("Keep this draft");

      await gateway.resolveDeferred("sessions.create");
      await expect.poll(() => pending.count()).toBe(0);
      await expect.poll(() => chatInputs(page).count()).toBe(2);
      await expect.poll(() => new URL(page.url()).pathname).toBe(controlUiSessionPath(key));
      expect(await parent.inputValue()).toBe("Keep this draft");
      expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("closes an unsent side chat without creating a session", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      const pending = page.locator(pendingPane);
      const side = pending.getByRole("textbox", { name: "Chat composer", exact: true });
      await side.fill("Never mind");
      await openChatSidePanelType(page, "Side chat");
      expect(await pending.count()).toBe(1);
      await pending.getByRole("button", { name: "Close pane", exact: true }).click();
      await expect.poll(() => pending.count()).toBe(0);
      await expect.poll(() => chatInputs(page).count()).toBe(1);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
    });
  });

  it("returns to the parent when the draft outlives the parent pane and is closed", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const parentUrl = page.url();
      await openChatSidePanelType(page, "Side chat");
      const pending = page.locator(pendingPane);
      await pending.getByRole("textbox", { name: "Chat composer" }).waitFor();
      await visibleChats(page)
        .first()
        .getByRole("button", { name: "Close pane", exact: true })
        .click();
      await expect.poll(() => visibleChats(page).count()).toBe(0);
      await pending.getByRole("button", { name: "Close pane", exact: true }).click();
      await expect.poll(() => pending.count()).toBe(0);
      await expect.poll(() => visibleChats(page).count()).toBe(1);
      await expect.poll(() => chatInputs(page).count()).toBe(1);
      expect(page.url()).toBe(parentUrl);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
    });
  });

  it("drops an unsent side chat on reload instead of restoring an uncreated session", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      await openChatSidePanelType(page, "Side chat");
      await page.locator(pendingPane).getByRole("textbox", { name: "Chat composer" }).waitFor();
      await page.reload();
      await chatInputs(page).first().waitFor();
      await expect.poll(() => visibleChats(page).count()).toBe(1);
      expect(await page.locator(pendingPane).count()).toBe(0);
      expect(await chatInputs(page).count()).toBe(1);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
    });
  });

  it("shows the side question while pending and closes the pane if the fork fails", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const parent = chatInputs(page).first();
      await gateway.deferNext("sessions.create");
      await parent.fill("/btw What changed?");
      await page.locator(".chat-send-btn--send:enabled").waitFor();
      await parent.press("Enter");
      expect((await gateway.waitForRequest("sessions.create")).params).toMatchObject({
        message: "What changed?",
        fork: true,
      });
      const pending = page.locator(pendingPane);
      await pending.getByText("What changed?", { exact: true }).waitFor();
      await pending.locator(".chat-working-indicator").waitFor();

      await gateway.rejectDeferred("sessions.create", { message: "Parent is no longer available" });
      await page.getByText("Parent is no longer available", { exact: false }).first().waitFor();
      await expect.poll(() => pending.count()).toBe(0);
      await expect.poll(() => chatInputs(page).count()).toBe(1);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("keeps the pending pane out of routing when clicked", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const parent = chatInputs(page).first();
      await gateway.deferNext("sessions.create");
      await parent.fill("/btw What changed?");
      await page.locator(".chat-send-btn--send:enabled").waitFor();
      await parent.press("Enter");
      const key = requestedKey(await gateway.waitForRequest("sessions.create"));
      const pending = page.locator(pendingPane);
      await pending.locator(".chat-working-indicator").click();
      expect(new URL(page.url()).pathname).not.toBe(controlUiSessionPath(key));
      expect(
        (await gateway.getRequests("sessions.resolve")).filter((request) =>
          JSON.stringify(request.params).includes(key),
        ),
      ).toHaveLength(0);
      expect(await visibleChats(page).count()).toBe(1);

      await gateway.resolveDeferred("sessions.create");
      await expect.poll(() => pending.count()).toBe(0);
      await expect.poll(() => chatInputs(page).count()).toBe(2);
      await expect.poll(() => new URL(page.url()).pathname).toBe(controlUiSessionPath(key));
    });
  });

  it("does not take focus after the user switched the parent pane to another session", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const parentKey = "agent:main:side-pending-parent";
      const otherKey = "agent:main:side-pending-other";
      const gateway = await installMockGateway(page, {
        sessionKey: parentKey,
        methodResponses: {
          "sessions.list": sessionsListResponse([
            sessionRow(parentKey, "Release planning", Date.parse("2026-08-15T06:05:00Z")),
            sessionRow(otherKey, "Customer notes", Date.parse("2026-08-15T06:00:00Z"), {
              sessionId: "55555555-5555-5555-5555-555555555555",
            }),
          ]),
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, parentKey));
      await gateway.deferNext("sessions.create");
      await chatInputs(page).first().fill("/btw What changed?");
      await page.locator(".chat-send-btn--send:enabled").waitFor();
      await chatInputs(page).first().press("Enter");
      const key = requestedKey(await gateway.waitForRequest("sessions.create"));
      await page.locator(pendingPane).waitFor();
      await page.locator(`.sidebar-recent-session[data-session-key="${otherKey}"]`).click();
      await expect.poll(() => page.url()).toContain("side-pending-other");
      const shown = page
        .locator("openclaw-chat-pane")
        .getByRole("textbox", { name: "Chat composer", exact: true })
        .filter({ visible: true });
      await expect.poll(() => shown.getAttribute("id")).toContain(encodeURIComponent(otherKey));
      const parent = page.locator(`[id="${await shown.getAttribute("id")}"]`);
      await parent.click();
      await parent.fill("Still typing here");

      await gateway.resolveDeferred("sessions.create");
      await expect.poll(() => page.locator(pendingPane).count()).toBe(0);
      await expect
        .poll(() => page.locator("openclaw-chat-pane.chat-pane-cache__pane--visible").count())
        .toBe(2);
      expect(page.url()).toContain("side-pending-other");
      expect(new URL(page.url()).pathname).not.toBe(controlUiSessionPath(key));
      expect(await parent.evaluate((el) => el === document.activeElement)).toBe(true);
      expect(await parent.inputValue()).toBe("Still typing here");
    });
  });
});
