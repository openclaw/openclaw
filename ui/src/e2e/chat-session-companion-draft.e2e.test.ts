import { expect, it } from "vitest";
import type { MockGatewayRequest } from "../test-helpers/control-ui-e2e.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { chatInputs, openSideDraft, sideDraftPane } from "./chat-side-fork.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Side chat draft composer" });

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

suite.define(() => {
  it("mentions a person in the first Side chat message", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "users.mentionable"],
        presenceUsers: [
          { self: true, id: "sender", identity: { type: "profile", id: "sender" }, name: "Sender" },
        ],
        methodResponses: {
          "users.mentionable": {
            users: [{ profileId: "harper", displayName: "Harper", online: true }],
            truncated: false,
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const side = await openSideDraft(page);
      await side.pressSequentially("Ask @ha");
      const menu = page.getByRole("listbox", { name: "Mention a person" });
      await menu.getByRole("option").first().click();
      await side.press("End");
      await side.pressSequentially("about it");
      await side.press("Enter");
      const create = await gateway.waitForRequest("sessions.create");
      expect(create.params).toMatchObject({
        fork: true,
        message: "Ask @Harper about it",
        mentions: [{ profileId: "harper" }],
      });
    });
  });

  it("sends a slash command typed first through the new Side chat", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const side = await openSideDraft(page);
      await side.fill("/status");
      await sideDraftPane(page).locator(".chat-send-btn--send:enabled").click();
      const create = await gateway.waitForRequest("sessions.create");
      expect(create.params).toMatchObject({ fork: true, surface: "side-chat" });
      expect(create.params).not.toHaveProperty("message");
      await expect.poll(() => sideDraftPane(page).count()).toBe(0);
      const sent = await gateway.waitForRequest("chat.send");
      expect(sent.params).toMatchObject({ message: "/status", sessionKey: requestedKey(create) });
    });
  });

  it("keeps the parent composer focused when the user returns to it during the copy", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      const parentUrl = page.url();
      const side = await openSideDraft(page);
      await gateway.deferNext("sessions.create");
      await side.fill("What changed?");
      await side.press("Enter");
      await gateway.waitForRequest("sessions.create");
      const parent = chatInputs(page).first();
      await parent.click();
      await parent.pressSequentially("Still typing");
      await gateway.resolveDeferred("sessions.create");
      await expect.poll(() => sideDraftPane(page).count()).toBe(0);
      await expect.poll(() => chatInputs(page).count()).toBe(2);
      await page.keyboard.type(" here");
      expect(await parent.inputValue()).toBe("Still typing here");
      expect(page.url()).toBe(parentUrl);
    });
  });

  it("keeps an unsent Side chat out of viewer presence", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "sessions.viewers.set"],
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      await gateway.waitForRequest("sessions.viewers.set");
      const side = await openSideDraft(page);
      const pending = sideDraftPane(page);
      const key = await pending.evaluate((element) =>
        "sessionKey" in element && typeof element.sessionKey === "string" ? element.sessionKey : "",
      );
      expect(key).toMatch(/^agent:main:dashboard:/u);
      await side.fill("What changed?");
      const watched = async () =>
        (await gateway.getRequests("sessions.viewers.set")).some((request) =>
          JSON.stringify(request.params).includes(key),
        );
      expect(await watched()).toBe(false);
      await side.press("Enter");
      await expect.poll(() => pending.count()).toBe(0);
      await expect.poll(watched).toBe(true);
    });
  });
});
