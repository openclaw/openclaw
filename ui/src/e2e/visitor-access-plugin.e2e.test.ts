import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  defaultControlUiFeatureMethods,
  reconnectMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { installNativePluginMockGateway } from "../test-helpers/control-ui-plugin-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { openSidebarPages } from "./sidebar-customization.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Visitor Access admin" });
const plugin = {
  pluginId: "visitor-access",
  rootDir: fileURLToPath(new URL("../../../extensions/visitor-access/", import.meta.url)),
  source: "src/control-ui.tsx",
};
const list = "visitor-access.admin.list";
const invite = "visitor-access.admin.invite";
const renew = "visitor-access.admin.renew";
const revoke = "visitor-access.admin.revoke";
const grantId = "808851c2-3699-44a8-868a-858846c17da6";
const accountSeats = {
  occupied: 19,
  capacity: 20,
  remaining: 1,
  status: "available",
  diagnostics: [],
};
const invitation = {
  accountSeats,
  grantId,
  githubAccountId: 42,
  invitationText: "Sign in at https://example.test with your GitHub account.",
  gatewayAccess: "Gateway access: restricted guest",
};
const inventory = {
  accountSeats,
  defaultTtlDays: 14,
  maxVisitors: 50,
  counts: { recorded: 1, unmanaged: 0, missingFromPolicy: 0 },
  grants: [
    {
      grantId,
      githubAccountId: 42,
      invitedGithubLogin: "river",
      state: "managed",
      welcome: { state: "pending" },
      gatewayAccess: invitation.gatewayAccess,
      expiresAt: "2027-01-31T12:00:00Z",
    },
  ],
  unmanaged: [],
  nextCursor: null,
};
const scenario = {
  nativePlugins: [plugin],
  featureMethods: [...defaultControlUiFeatureMethods, list, invite, renew, revoke],
};
const viewport = { width: 1280, height: 900 };
suite.define(() => {
  it("keeps visitor navigation and reads out of non-admin connections", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      const gateway = await installNativePluginMockGateway(page, {
        ...scenario,
        operatorScopes: ["operator.read"],
      });
      await page.goto(suite.server.baseUrl + "new");
      await gateway.waitForRequest("plugins.controlUi.report");
      const pages = await openSidebarPages(page);
      await pages.getByRole("link", { name: "Customize", exact: true }).waitFor();
      expect(await pages.getByRole("link", { name: "Visitors" }).count()).toBe(0);
      expect(await gateway.getRequests(list)).toHaveLength(0);
    });
  });
  it("keeps an interrupted renewal unresolved until the refreshed grant is reviewed", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      const gateway = await installNativePluginMockGateway(page, {
        ...scenario,
        operatorScopes: ["operator.admin"],
        methodResponses: { [list]: inventory, [renew]: { ...invitation, outcome: "renewed" } },
      });
      await page.goto(suite.server.baseUrl + "plugin?plugin=visitor-access&id=visitors");
      const surface = page.locator(".visitor-admin");
      const button = (name: string) => surface.getByRole("button", { name, exact: true });
      await button("Renew").click();
      await surface.getByLabel("Days from now").fill("21");
      const deferred = await gateway.deferNext(renew);
      await button("Confirm renewal").click();
      await gateway.waitForRequest(renew, { after: deferred });
      await gateway.setMethodResponse(list, {
        ...inventory,
        grants: [{ ...inventory.grants[0], expiresAt: null }],
      });
      await reconnectMockGateway(page, gateway);
      await surface.getByRole("article").getByText("No expiry", { exact: true }).waitFor();
      await surface
        .getByRole("alert")
        .getByText(/outcome could not be confirmed/)
        .waitFor();
      expect(await button("Confirm renewal").isDisabled()).toBe(true);
      await surface.getByLabel("Days from now").press("Enter");
      expect(await gateway.getRequests(renew)).toHaveLength(1);
      const review = await gateway.deferNext(list);
      await button("Review visitor list").click();
      await gateway.waitForRequest(list, { after: review });
      await gateway.rejectDeferred(list, { code: "UNAVAILABLE", message: "Inventory unavailable" });
      await surface.getByRole("dialog").waitFor({ state: "hidden" });
      await surface
        .getByRole("alert")
        .getByText(/Inventory unavailable/)
        .waitFor();
      expect(await button("Renew").isDisabled()).toBe(true);
      expect(await button("Invite visitor").isDisabled()).toBe(true);
      await surface
        .getByRole("alert")
        .getByText(/outcome could not be confirmed/)
        .waitFor();
      await button("Refresh").click();
      await surface
        .getByRole("alert")
        .getByText(/outcome could not be confirmed/)
        .waitFor();
      expect(await gateway.getRequests(renew)).toHaveLength(1);
      await button("Renew").click();
      expect(await button("Confirm renewal").isEnabled()).toBe(true);
      await button("Cancel").click();
    });
  });
  it("invites from Pages and confirms renewals and cancellations by grant ID", async () => {
    await suite.withPage(
      { viewport, permissions: ["clipboard-write", "clipboard-read"] },
      async ({ page }) => {
        const gateway = await installNativePluginMockGateway(page, {
          ...scenario,
          operatorScopes: ["operator.admin"],
          methodResponses: {
            [list]: inventory,
            [invite]: { ...invitation, outcome: "invited" },
            [renew]: { ...invitation, outcome: "renewed" },
            [revoke]: {
              outcome: "revoked",
              stop: "unconfirmed",
              recovery:
                "Inspect the affected session’s worker placement and use placement Stop or reclaim.",
            },
          },
        });
        await page.goto(suite.server.baseUrl + "new");
        const pages = await openSidebarPages(page);
        await pages.getByRole("link", { name: "Visitors", exact: true }).click();
        const surface = page.locator(".visitor-admin");
        const button = (name: string) => surface.getByRole("button", { name, exact: true });
        await surface
          .getByText("Profile not linked · Sign-in activity: unknown · Welcome: pending")
          .waitFor();
        const linked = { ...inventory.grants[0], profileId: "existing-profile" };
        await gateway.setMethodResponse(list, { ...inventory, grants: [linked] });
        await button("Refresh").click();
        await surface
          .getByText("Profile linked · Sign-in activity: unknown · Welcome: pending")
          .waitFor();
        await gateway.setMethodResponse(list, {
          ...inventory,
          grants: [
            {
              ...linked,
              welcome: { state: "pending", sessionKey: "agent:main:dashboard:visitor-welcome" },
            },
          ],
        });
        await button("Refresh").click();
        await surface
          .getByText("Profile linked · Sign-in activity: recorded · Welcome: pending")
          .waitFor();
        await button("Invite visitor").click();
        await surface.getByLabel("Invite by").selectOption("github");
        await surface.getByLabel("GitHub login").fill("river");
        await surface.getByLabel("Days from now").fill("7");
        await surface.getByLabel("Note for the visitor").fill("Welcome");
        await gateway.setOnline(false);
        await gateway.closeLatest(1001, "offline");
        await page.waitForFunction(
          () => window.openclawControlUi?.snapshot().gatewayPhase === "reconnecting",
        );
        expect(await button("Create invitation").isDisabled()).toBe(true);
        await surface.getByLabel("GitHub login").press("Enter");
        expect(await gateway.getRequests(invite)).toHaveLength(0);
        await gateway.setOnline(true);
        await page.waitForFunction(
          () => window.openclawControlUi?.snapshot().gatewayPhase === "connected",
        );
        await button("Create invitation").click();
        expect((await gateway.waitForRequest(invite)).params).toEqual({
          github: "river",
          days: 7,
          note: "Welcome",
        });
        await button("Copy invitation").click();
        await surface.getByText("Invitation copied.").waitFor();
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
          invitation.invitationText,
        );
        await surface
          .getByRole("article")
          .getByText(/Invited as @river/)
          .waitFor();
        await button("Renew").click();
        await surface
          .getByRole("dialog")
          .getByText(/Invited as @river/)
          .waitFor();
        await surface.getByRole("combobox", { name: "Expiry" }).selectOption("forever");
        await button("Confirm renewal").click();
        expect((await gateway.waitForRequest(renew)).params).toEqual({ grantId, forever: true });
        await surface.getByText("Invitation renewed").waitFor();
        await button("Revoke").click();
        await surface
          .getByRole("dialog")
          .getByText(/Invited as @river/)
          .waitFor();
        await button("Cancel").click();
        expect(await gateway.getRequests(revoke)).toHaveLength(0);
        await button("Revoke").click();
        await button("Revoke invitation").click();
        expect((await gateway.waitForRequest(revoke)).params).toEqual({ grantId });
        await surface.getByText(/Invitation revoked.*worker placement.*Stop or reclaim/).waitFor();
        await button("Invite visitor").click();
        await surface.getByLabel("Sign-in email").fill("private@example.test");
        await gateway.setOperatorScopes(["operator.read"]);
        await reconnectMockGateway(page, gateway);
        await surface.waitFor({ state: "detached" });
        await gateway.setOperatorScopes(["operator.admin"]);
        await reconnectMockGateway(page, gateway);
        await page.goto(suite.server.baseUrl + "plugin?plugin=visitor-access&id=visitors");
        await button("Invite visitor").click();
        expect(await surface.getByLabel("Sign-in email").inputValue()).toBe("");
      },
    );
  });
});
