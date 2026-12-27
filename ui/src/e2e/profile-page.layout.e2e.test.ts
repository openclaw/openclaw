import { expect } from "playwright/test";
import { it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Profile account status layout" });
const profile = {
  id: "11111111-1111-4111-8111-111111111111",
  displayName: "Profile reader",
  avatarMime: null,
  mergedInto: null,
  createdAt: 1,
  updatedAt: 2,
  emails: ["reader@example.test"],
  githubIdentity: null,
  hasAvatar: false,
};

suite.define(() => {
  it.each([
    { name: "empty", providers: [] },
    { name: "populated", providers: ["openai", "anthropic"] },
  ])(
    "keeps the GitHub action in place as the $name account list resolves",
    async ({ providers }) => {
      await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
        const gateway = await installMockGateway(page, {
          presenceUsers: [{ self: true, id: profile.id, name: profile.displayName }],
          heldMethods: ["users.listModelAccounts", "users.github.status"],
          methodResponses: { "users.self": { profile } },
        });
        await page.goto(new URL("/settings/profile", suite.server.baseUrl).href);
        await gateway.waitForRequest("users.listModelAccounts");
        await gateway.waitForRequest("users.github.status");
        const accounts = page.locator("openclaw-model-accounts");
        const action = page.locator('[data-github-connection="personal"] button');
        const label = action.locator("span:visible");
        await expect(accounts.getByRole("status")).toBeVisible();
        await expect(action).toHaveAccessibleName("Manage accounts");
        await expect(label).toHaveText(["Manage"]);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const pending = await action.boundingBox();
        expect(pending).not.toBeNull();

        if (!providers.length) {
          await gateway.resolveDeferred("users.listModelAccounts");
          await expect(accounts).toContainText("No personal default selected.");
          expect(await action.boundingBox()).toEqual(pending);
        }
        await gateway.resolveDeferred("users.github.status");
        await expect(action).toHaveAccessibleName("Connect My GitHub");
        await expect(label).toHaveText(["Connect"]);
        await expect(action).toBeEnabled();
        expect(await action.boundingBox()).toEqual(pending);
        if (providers.length) {
          await gateway.resolveDeferred("users.listModelAccounts", {
            profileId: profile.id,
            accounts: providers.map((provider) => ({
              provider,
              label: provider,
              authType: "oauth",
              authProfileId: provider + ":personal",
              selected: false,
            })),
            links: [],
          });
          await expect(accounts.locator(".profile-auth-account-picker")).toHaveCount(
            providers.length,
          );
          expect(await action.boundingBox()).toEqual(pending);
        }
      });
    },
  );

  it.each([
    { name: "unavailable", accounts: [] },
    {
      name: "linked",
      accounts: [{ accountId: "default", available: true, senderIds: ["123456789012345678"] }],
    },
  ])("keeps mobile account geometry when Discord becomes $name", async ({ accounts }) => {
    await suite.withPage({ viewport: { width: 390, height: 844 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        presenceUsers: [{ self: true, id: profile.id, name: profile.displayName }],
        heldMethods: ["users.channelIdentity"],
        methodResponses: { "users.self": { profile } },
      });
      await page.goto(new URL("/settings/profile", suite.server.baseUrl).href);
      await expect(page.getByRole("textbox", { name: "Display name", exact: true })).toBeEnabled();
      await gateway.waitForRequest("users.channelIdentity");
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const row = page.locator(".settings-row").filter({
        has: page.locator(".settings-row__title", { hasText: "Discord account" }),
      });
      const control = row.locator(".settings-row__control");
      await expect(row.getByRole("button", { name: "Connect Discord" })).toHaveAttribute(
        "aria-busy",
        "true",
      );
      const pendingRow = await row.boundingBox();
      const pendingControl = await control.boundingBox();
      expect(pendingRow).not.toBeNull();
      expect(pendingControl).not.toBeNull();

      await gateway.resolveDeferred("users.channelIdentity", { status: "ready", accounts });
      if (accounts.length) {
        await expect(row.getByRole("button", { name: "Disconnect" })).toBeEnabled();
        await expect(row).toContainText("Verified");
      } else {
        await expect(row).toContainText("An admin needs to set up a Discord account");
        await expect(row.getByRole("button")).toHaveCount(0);
      }
      expect(await row.boundingBox()).toEqual(pendingRow);
      expect(await control.boundingBox()).toEqual(pendingControl);
    });
  });
});
