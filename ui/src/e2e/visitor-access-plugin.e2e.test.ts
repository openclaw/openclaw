import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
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
      expired: false,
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
  it("uses server expiry independently of drift across pagination, refresh, and reconnect", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      const rows = [
        { account: 41, state: "managed", expired: false, expiresAt: "2099-01-01T00:00:00Z" },
        { account: 42, state: "expired", expired: true, expiresAt: "2099-01-01T00:00:00Z" },
        { account: 43, state: "managed", expired: false, expiresAt: null },
        {
          account: 44,
          state: "missing_from_policy",
          expired: false,
          expiresAt: "2099-01-01T00:00:00Z",
        },
        {
          account: 45,
          state: "missing_from_policy",
          expired: true,
          expiresAt: "2099-01-01T00:00:00Z",
        },
        { account: 46, state: "missing_from_policy", expired: false, expiresAt: null },
      ].map(({ account, ...state }) =>
        Object.assign({}, inventory.grants[0], state, {
          githubAccountId: account,
          grantId: "00000000-0000-4000-8000-" + String(account).padStart(12, "0"),
        }),
      );
      const full = {
        ...inventory,
        counts: { ...inventory.counts, recorded: 6, missingFromPolicy: 3 },
        grants: rows,
      };
      const first = {
        ...full,
        grants: rows.slice(0, 3),
        nextCursor: "v1:" + "a".repeat(64) + ":3",
        omitted: 3,
      };
      const gateway = await installNativePluginMockGateway(page, {
        ...scenario,
        operatorScopes: ["operator.admin"],
        methodResponses: {
          [list]: first,
          [renew]: {
            ...invitation,
            grantId: rows[3]!.grantId,
            githubAccountId: 44,
            outcome: "renewed",
          },
        },
      });
      await page.goto(suite.server.baseUrl + "plugin?plugin=visitor-access&id=visitors");
      const surface = page.locator(".visitor-admin");
      const row = (account: number) =>
        surface.getByRole("article").filter({ hasText: "GitHub account " + account });
      const check = async () => {
        expect(await row(45).getByRole("button", { name: "Renew", exact: true }).isDisabled()).toBe(
          true,
        );
        for (const data of rows) {
          const item = row(data.githubAccountId);
          expect(await item.getByRole("button", { name: "Renew", exact: true }).isDisabled()).toBe(
            data.expired,
          );
          expect(await item.getByRole("button", { name: "Revoke", exact: true }).isEnabled()).toBe(
            true,
          );
          if (data.expired) {
            await item.getByText(/^Expired |Missing from policy · Expired /).waitFor();
            await item
              .getByText("Use Invite visitor to start a new invitation.", { exact: true })
              .waitFor();
          }
          if (data.state === "missing_from_policy") {
            await item.getByText(/^Missing from policy/).waitFor();
          }
        }
      };
      await surface.getByRole("button", { name: "Show more (3 remaining)", exact: true }).waitFor();
      await gateway.setMethodResponse(list, { ...full, grants: rows.slice(3), omitted: 0 });
      await surface.getByRole("button", { name: "Show more (3 remaining)", exact: true }).click();
      await row(46).waitFor();
      await check();
      await gateway.setMethodResponse(list, full);
      await surface.getByRole("button", { name: "Refresh", exact: true }).click();
      await expect.poll(() => surface.getByRole("article").count()).toBe(6);
      await expect
        .poll(() => row(44).getByRole("button", { name: "Renew", exact: true }).isEnabled())
        .toBe(true);
      await check();
      await reconnectMockGateway(page, gateway);
      await expect
        .poll(() => row(44).getByRole("button", { name: "Renew", exact: true }).isEnabled())
        .toBe(true);
      await check();
      expect(await gateway.getRequests(renew)).toHaveLength(0);
      expect(await gateway.getRequests(invite)).toHaveLength(0);
      await row(44).getByRole("button", { name: "Renew", exact: true }).click();
      await surface.getByRole("button", { name: "Confirm renewal", exact: true }).click();
      await surface.getByText("Invitation renewed", { exact: true }).waitFor();
      expect((await gateway.getRequests(renew)).map((request) => request.params)).toEqual([
        { grantId: rows[3]!.grantId, selectedRecipient: { githubAccountId: 44 }, days: 14 },
      ]);
    });
  });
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
  it.each(["before settlement", "after reply loss"] as const)(
    "keeps recovery with the account when navigating away %s",
    async (timing) => {
      await suite.withPage({ viewport }, async ({ page }) => {
        const firstPage = {
          ...inventory,
          counts: { ...inventory.counts, recorded: 2 },
          grants: [
            {
              ...inventory.grants[0],
              grantId: "20a8296d-4771-4c81-aa92-12245e6038a4",
              githubAccountId: 41,
            },
          ],
          nextCursor: "v1:" + "a".repeat(64) + ":1",
          omitted: 1,
        };
        const lastPage = {
          ...firstPage,
          grants: [{ ...inventory.grants[0], expiresAt: null }],
          nextCursor: null,
          omitted: 0,
        };
        const gateway = await installNativePluginMockGateway(page, {
          ...scenario,
          operatorScopes: ["operator.admin"],
          methodResponses: {
            [list]: firstPage,
            [renew]: { ...invitation, outcome: "renewed" },
            "plugins.list": { plugins: [], diagnostics: [], mutationAllowed: true },
          },
        });
        await page.goto(suite.server.baseUrl + "settings/plugins?tab=advanced");
        await page.getByRole("heading", { name: "Plugins", exact: true }).waitFor();
        const surface = page.locator(".visitor-admin");
        const button = (name: string) => surface.getByRole("button", { name, exact: true });
        const openVisitors = async () => {
          const pages = await openSidebarPages(page);
          await pages.getByRole("link", { name: "Visitors", exact: true }).click();
          await surface.getByRole("heading", { name: "Visitors", exact: true }).waitFor();
        };
        const leave = async () => {
          await page.goBack();
          await page.getByRole("heading", { name: "Plugins", exact: true }).waitFor();
          await surface.waitFor({ state: "detached" });
        };
        await openVisitors();
        await gateway.setMethodResponse(list, lastPage);
        await button("Show more (1 remaining)").click();
        const row = surface.getByRole("article").filter({ hasText: "GitHub account 42" });
        await row.getByRole("button", { name: "Renew", exact: true }).click();
        await surface.getByLabel("Days from now").fill("21");
        const deferred = await gateway.deferNext(renew);
        await button("Confirm renewal").click();
        await gateway.waitForRequest(renew, { after: deferred });
        await gateway.setMethodResponse(list, firstPage);
        if (timing === "before settlement") {
          await leave();
          await openVisitors();
          await surface
            .getByText("Waiting for the invitation change to finish…", { exact: true })
            .waitFor();
          expect(await button("Invite visitor").isDisabled()).toBe(true);
          await leave();
          await reconnectMockGateway(page, gateway);
        } else {
          await reconnectMockGateway(page, gateway);
          await surface
            .getByRole("alert")
            .getByText(/outcome could not be confirmed/)
            .waitFor();
          await button("Review visitor list").click();
          await surface.getByRole("dialog").waitFor({ state: "hidden" });
          await leave();
        }
        await openVisitors();
        await surface
          .getByRole("alert")
          .getByText(/outcome could not be confirmed/)
          .waitFor();
        await expect.poll(() => button("Refresh").isEnabled()).toBe(true);
        expect(await button("Invite visitor").isDisabled()).toBe(true);
        expect(await row.count()).toBe(0);
        await gateway.setMethodResponse(list, lastPage);
        await button("Show more (1 remaining)").click();
        await expect
          .poll(() => row.getByRole("button", { name: "Renew", exact: true }).isEnabled())
          .toBe(true);
        expect(await gateway.getRequests(renew)).toHaveLength(1);
        const hello = await evaluateControlUiContext(
          page,
          (context) => context.gateway.snapshot.hello,
        );
        expect(hello?.auth).toBeTruthy();
        await gateway.setMethodResponse("connect", {
          ...hello,
          auth: { ...hello!.auth, recoveryScope: "e2e-second-admin" },
          server: { ...hello!.server, connId: "second-admin-connection" },
        });
        await gateway.setMethodResponse(list, firstPage);
        await reconnectMockGateway(page, gateway);
        await openVisitors();
        await expect.poll(() => button("Invite visitor").isEnabled()).toBe(true);
        expect(await surface.getByText(/outcome could not be confirmed/).count()).toBe(0);
        expect(await gateway.getRequests(renew)).toHaveLength(1);
      });
    },
  );
  it.each(["email", "github"] as const)(
    "keeps %s recovery bound across correction, reconnect, and navigation",
    async (kind) => {
      await suite.withPage({ viewport }, async ({ page }) => {
        const selectedRecipient =
          kind === "email" ? { email: "guest@example.test" } : { githubAccountId: 42 };
        const listed =
          kind === "email"
            ? {
                ...inventory,
                grants: [
                  {
                    ...inventory.grants[0],
                    email: "guest@example.test",
                    githubAccountId: undefined,
                  },
                ],
              }
            : inventory;
        const gateway = await installNativePluginMockGateway(page, {
          ...scenario,
          operatorScopes: ["operator.admin"],
          methodResponses: {
            [list]: listed,
            [renew]: { ...invitation, outcome: "renewed" },
            [invite]: { ...invitation, outcome: "invited" },
            "plugins.list": { plugins: [], diagnostics: [], mutationAllowed: true },
          },
        });
        await page.goto(suite.server.baseUrl + "settings/plugins?tab=advanced");
        await page.getByRole("heading", { name: "Plugins", exact: true }).waitFor();
        const openVisitors = async () => {
          const pages = await openSidebarPages(page);
          await pages.getByRole("link", { name: "Visitors", exact: true }).click();
        };
        await openVisitors();
        const surface = page.locator(".visitor-admin");
        const button = (name: string) => surface.getByRole("button", { name, exact: true });
        await button("Renew").click();
        await surface.getByLabel("Days from now").fill("21");
        await surface.getByLabel("Note for the visitor").fill("Retain this draft");
        const pending = await gateway.deferNext(renew);
        await button("Confirm renewal").click();
        await gateway.waitForRequest(renew, { after: pending });
        await gateway.rejectDeferred(renew, {
          code: "INVALID_REQUEST",
          message:
            "Multiple invitations have that grantId. No changes were made. Choose Invite visitor with the exact recipient.",
          details: { mutationAccepted: false, reason: "ambiguous_grant" },
        });
        await surface
          .getByRole("alert")
          .getByText(/No changes were made/)
          .waitFor();
        expect(await button("Confirm renewal").count()).toBe(0);
        await surface.getByLabel("Days from now").press("Enter");
        expect(await gateway.getRequests(renew)).toHaveLength(1);
        await surface
          .getByRole("dialog")
          .getByRole("button", { name: "Invite visitor", exact: true })
          .click();
        await surface
          .getByRole("heading", { name: "Renew selected invitation", exact: true })
          .waitFor();
        expect(await surface.getByLabel("Invite by").isDisabled()).toBe(true);
        expect(await surface.getByLabel("Invite by").inputValue()).toBe(kind);
        const identity = surface.getByLabel(kind === "email" ? "Sign-in email" : "GitHub login");
        expect(await identity.inputValue()).toBe(kind === "email" ? "guest@example.test" : "");
        const wrong = kind === "email" ? "other@example.test" : "wrong-login";
        await identity.fill(wrong);
        const mismatch = await gateway.deferNext(renew);
        await button("Confirm renewal").click();
        await gateway.waitForRequest(renew, { after: mismatch });
        await gateway.rejectDeferred(renew, {
          code: "INVALID_REQUEST",
          message:
            "The entered recipient does not match the selected invitation. No changes were made.",
          details: { mutationAccepted: false },
        });
        await surface
          .getByRole("alert")
          .getByText(/does not match/)
          .waitFor();
        expect(await gateway.getRequests(invite)).toHaveLength(0);
        expect((await gateway.getRequests(renew))[1]?.params).toEqual({
          grantId,
          selectedRecipient,
          [kind]: wrong,
          days: 21,
          note: "Retain this draft",
        });
        await reconnectMockGateway(page, gateway);
        await expect.poll(() => button("Confirm renewal").isEnabled()).toBe(true);
        expect(await identity.inputValue()).toBe(wrong);
        expect(await surface.getByLabel("Days from now").inputValue()).toBe("21");
        expect(await surface.getByLabel("Note for the visitor").inputValue()).toBe(
          "Retain this draft",
        );
        const matching = kind === "email" ? "guest@example.test" : "renamed-login";
        await identity.fill(matching);
        await button("Confirm renewal").click();
        await surface.getByText("Invitation renewed", { exact: true }).waitFor();
        expect((await gateway.getRequests(renew))[2]?.params).toEqual({
          grantId,
          selectedRecipient,
          [kind]: matching,
          days: 21,
          note: "Retain this draft",
        });
        expect(await gateway.getRequests(invite)).toHaveLength(0);
        await page.goBack();
        await page.getByRole("heading", { name: "Plugins", exact: true }).waitFor();
        await openVisitors();
        await button("Invite visitor").click();
        await surface.getByRole("heading", { name: "Invite visitor", exact: true }).waitFor();
        expect(await surface.getByLabel("Invite by").isEnabled()).toBe(true);
        await surface.getByLabel("Sign-in email").fill("new@example.test");
        await button("Create invitation").click();
        await surface.getByText("Invitation ready", { exact: true }).waitFor();
        expect((await gateway.getRequests(invite)).map((r) => r.params)).toEqual([
          { email: "new@example.test", days: 14 },
        ]);
      });
    },
  );
  it("keeps an uncertain recovery bound to the original recipient across navigation and pagination", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      const firstPage = {
        ...inventory,
        counts: { ...inventory.counts, recorded: 2 },
        grants: [
          { ...inventory.grants[0], githubAccountId: undefined, email: "other@example.test" },
        ],
        nextCursor: "v1:" + "a".repeat(64) + ":1",
        omitted: 1,
      };
      const lastPage = { ...inventory, counts: firstPage.counts };
      const gateway = await installNativePluginMockGateway(page, {
        ...scenario,
        operatorScopes: ["operator.admin"],
        methodResponses: {
          [list]: firstPage,
          [renew]: { ...invitation, outcome: "renewed" },
          "plugins.list": { plugins: [], diagnostics: [], mutationAllowed: true },
        },
      });
      await page.goto(suite.server.baseUrl + "settings/plugins?tab=advanced");
      await page.getByRole("heading", { name: "Plugins", exact: true }).waitFor();
      const openVisitors = async () => {
        const pages = await openSidebarPages(page);
        await pages.getByRole("link", { name: "Visitors", exact: true }).click();
      };
      await openVisitors();
      const surface = page.locator(".visitor-admin");
      const button = (name: string) => surface.getByRole("button", { name, exact: true });
      await button("Show more (1 remaining)").waitFor();
      await gateway.setMethodResponse(list, lastPage);
      await button("Show more (1 remaining)").click();
      await surface
        .getByRole("article")
        .filter({ hasText: "GitHub account 42" })
        .getByRole("button", { name: "Renew", exact: true })
        .click();
      const refused = await gateway.deferNext(renew);
      await button("Confirm renewal").click();
      await gateway.waitForRequest(renew, { after: refused });
      await gateway.rejectDeferred(renew, {
        code: "INVALID_REQUEST",
        message: "Ambiguous selection. No changes were made.",
        details: { mutationAccepted: false, reason: "ambiguous_grant" },
      });
      await surface
        .getByRole("dialog")
        .getByRole("button", { name: "Invite visitor", exact: true })
        .click();
      await surface.getByLabel("GitHub login").fill("current-login");
      const pending = await gateway.deferNext(renew);
      await button("Confirm renewal").click();
      await gateway.waitForRequest(renew, { after: pending });
      await page.goBack();
      await page.getByRole("heading", { name: "Plugins", exact: true }).waitFor();
      await gateway.setMethodResponse(list, firstPage);
      await reconnectMockGateway(page, gateway);
      await openVisitors();
      await surface
        .getByRole("alert")
        .getByText(/outcome could not be confirmed/)
        .waitFor();
      await expect.poll(() => button("Refresh").isEnabled()).toBe(true);
      expect(await button("Invite visitor").isDisabled()).toBe(true);
      expect(
        await surface.getByRole("article").filter({ hasText: "GitHub account 42" }).count(),
      ).toBe(0);
      await gateway.setMethodResponse(list, lastPage);
      await button("Show more (1 remaining)").click();
      await expect.poll(() => button("Invite visitor").isEnabled()).toBe(true);
      expect((await gateway.getRequests(renew))[1]?.params).toMatchObject({
        grantId,
        selectedRecipient: { githubAccountId: 42 },
        github: "current-login",
      });
      expect(await gateway.getRequests(renew)).toHaveLength(2);
      expect(await gateway.getRequests(invite)).toHaveLength(0);
    });
  });

  it.each(["review list", "Escape", "leave before reply", "leave after reply"] as const)(
    "retires dialog-only renewal guidance on %s",
    async (exit) => {
      await suite.withPage({ viewport }, async ({ page }) => {
        const gateway = await installNativePluginMockGateway(page, {
          ...scenario,
          operatorScopes: ["operator.admin"],
          methodResponses: {
            [list]: inventory,
            [invite]: { ...invitation, outcome: "invited" },
            "plugins.list": { plugins: [], diagnostics: [], mutationAllowed: true },
          },
        });
        await page.goto(suite.server.baseUrl + "settings/plugins?tab=advanced");
        await page.getByRole("heading", { name: "Plugins", exact: true }).waitFor();
        const openVisitors = async () => {
          const pages = await openSidebarPages(page);
          await pages.getByRole("link", { name: "Visitors", exact: true }).click();
        };
        const leave = async () => {
          await page.goBack();
          await page.getByRole("heading", { name: "Plugins", exact: true }).waitFor();
        };
        await openVisitors();
        const surface = page.locator(".visitor-admin");
        const button = (name: string) => surface.getByRole("button", { name, exact: true });
        const message =
          "Multiple invitations have that grantId. No changes were made. Choose Invite visitor and enter the exact email or GitHub account to renew one recipient.";
        await button("Renew").click();
        await surface.getByLabel("Days from now").fill("21");
        const pending = await gateway.deferNext(renew);
        await button("Confirm renewal").click();
        await gateway.waitForRequest(renew, { after: pending });
        if (exit === "leave before reply") {
          await leave();
        }
        await gateway.rejectDeferred(renew, {
          code: "INVALID_REQUEST",
          message,
          details: { mutationAccepted: false, reason: "ambiguous_grant" },
        });
        if (exit === "leave before reply") {
          await openVisitors();
        } else {
          await surface.getByRole("dialog").getByText(message, { exact: true }).waitFor();
          if (exit === "review list") {
            await button("Review visitor list").click();
          } else if (exit === "Escape") {
            await page.keyboard.press("Escape");
          } else {
            await leave();
            await openVisitors();
          }
        }
        await surface.getByRole("dialog").waitFor({ state: "hidden" });
        await surface
          .getByRole("alert")
          .getByText(
            "No changes were made. Select an invitation from the visitor list to start again.",
            { exact: true },
          )
          .waitFor();
        expect(await surface.getByText(message, { exact: true }).count()).toBe(0);
        await button("Refresh").click();
        await expect.poll(() => button("Renew").isEnabled()).toBe(true);
        expect(await surface.getByText(message, { exact: true }).count()).toBe(0);
        expect((await gateway.getRequests(renew))[0]?.params).toEqual({
          grantId,
          selectedRecipient: { githubAccountId: 42 },
          days: 21,
        });
        expect(await gateway.getRequests(renew)).toHaveLength(1);
        expect(await gateway.getRequests(invite)).toHaveLength(0);
        await button("Invite visitor").click();
        await surface.getByRole("heading", { name: "Invite visitor", exact: true }).waitFor();
        expect(await surface.getByLabel("Invite by").isEnabled()).toBe(true);
        expect(await surface.getByLabel("Days from now").inputValue()).toBe("14");
        expect(await surface.getByText(/No changes were made/).count()).toBe(0);
        await surface.getByLabel("Sign-in email").fill("new@example.test");
        await button("Create invitation").click();
        await surface.getByText("Invitation ready", { exact: true }).waitFor();
        expect((await gateway.getRequests(invite))[0]?.params).toEqual({
          email: "new@example.test",
          days: 14,
        });
      });
    },
  );

  it.each([
    { action: "renew", exit: "review list" },
    { action: "revoke", exit: "Escape" },
    { action: "renew", exit: "leave before reply" },
    { action: "revoke", exit: "reconnect" },
  ] as const)("retires stale $action and refreshes on $exit", async ({ action, exit }) => {
    await suite.withPage({ viewport }, async ({ page }) => {
      const freshId = "20a8296d-4771-4c81-aa92-12245e6038a4";
      const fresh = {
        ...inventory,
        grants: [{ ...inventory.grants[0], grantId: freshId, githubAccountId: 43 }],
      };
      const method = action === "renew" ? renew : revoke;
      const gateway = await installNativePluginMockGateway(page, {
        ...scenario,
        operatorScopes: ["operator.admin"],
        methodResponses: {
          [list]: inventory,
          [renew]: { ...invitation, grantId: freshId, githubAccountId: 43, outcome: "renewed" },
          "plugins.list": { plugins: [], diagnostics: [], mutationAllowed: true },
        },
      });
      await page.goto(suite.server.baseUrl + "settings/plugins?tab=advanced");
      await page.getByRole("heading", { name: "Plugins", exact: true }).waitFor();
      const openVisitors = async () => {
        const pages = await openSidebarPages(page);
        await pages.getByRole("link", { name: "Visitors", exact: true }).click();
      };
      await openVisitors();
      const surface = page.locator(".visitor-admin");
      const button = (name: string) => surface.getByRole("button", { name, exact: true });
      const confirmation = action === "renew" ? "Confirm renewal" : "Revoke invitation";
      await button(action === "renew" ? "Renew" : "Revoke").click();
      const request = await gateway.deferNext(method);
      await button(confirmation).click();
      await gateway.waitForRequest(method, { after: request });
      if (exit === "leave before reply") {
        await page.goBack();
        await page.getByRole("heading", { name: "Plugins", exact: true }).waitFor();
      }
      await gateway.setMethodResponse(list, fresh);
      await gateway.rejectDeferred(method, {
        code: "INVALID_REQUEST",
        message: "Selection changed.",
        details: { mutationAccepted: false, reason: "stale_grant" },
      });
      if (exit === "leave before reply") {
        await openVisitors();
      } else {
        await surface
          .getByRole("dialog")
          .getByText("Selection changed.", { exact: true })
          .waitFor();
        expect(await button(confirmation).count()).toBe(0);
        if (action === "renew") {
          await surface.getByLabel("Days from now").press("Enter");
        }
        expect(await gateway.getRequests(method)).toHaveLength(1);
        if (exit === "reconnect") {
          await reconnectMockGateway(page, gateway);
          await expect.poll(() => button("Review visitor list").isEnabled()).toBe(true);
          expect(await button(confirmation).count()).toBe(0);
          await button("Review visitor list").click();
        } else {
          const refresh = await gateway.deferNext(list);
          if (exit === "Escape") {
            await page.keyboard.press("Escape");
          } else {
            await button("Review visitor list").click();
          }
          await gateway.waitForRequest(list, { after: refresh });
          await gateway.rejectDeferred(list, {
            code: "UNAVAILABLE",
            message: "Inventory unavailable",
          });
          await surface
            .getByRole("alert")
            .getByText(/Inventory unavailable/)
            .waitFor();
          expect(await surface.getByRole("article").count()).toBe(0);
          expect(await button("Invite visitor").isDisabled()).toBe(true);
          await button("Refresh").click();
        }
      }
      await surface.getByRole("dialog").waitFor({ state: "hidden" });
      const row = surface.getByRole("article").filter({ hasText: "GitHub account 43" });
      await row.waitFor();
      expect(
        await surface.getByRole("article").filter({ hasText: "GitHub account 42" }).count(),
      ).toBe(0);
      await row.getByRole("button", { name: "Renew", exact: true }).click();
      await button("Confirm renewal").click();
      await surface.getByText("Invitation renewed", { exact: true }).waitFor();
      expect((await gateway.getRequests(renew)).at(-1)?.params).toEqual({
        grantId: freshId,
        selectedRecipient: { githubAccountId: 43 },
        days: 14,
      });
    });
  });

  it("leaves refused cancellation safely and keeps an unmarked outcome uncertain", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      const gateway = await installNativePluginMockGateway(page, {
        ...scenario,
        operatorScopes: ["operator.admin"],
        methodResponses: { [list]: inventory },
      });
      await page.goto(suite.server.baseUrl + "plugin?plugin=visitor-access&id=visitors");
      const surface = page.locator(".visitor-admin");
      const button = (name: string) => surface.getByRole("button", { name, exact: true });
      const message =
        "No changes were made. Use a unique invitation ID or explicit email. A linked GitHub login can revoke other email invitations and stop their work; resolve the ID ambiguity for GitHub.";
      await button("Revoke").click();
      const pending = await gateway.deferNext(revoke);
      await button("Revoke invitation").click();
      await gateway.waitForRequest(revoke, { after: pending });
      await gateway.rejectDeferred(revoke, {
        code: "INVALID_REQUEST",
        message,
        details: { mutationAccepted: false, reason: "ambiguous_grant" },
      });
      await surface.getByRole("alert").getByText(message, { exact: true }).waitFor();
      expect(await surface.getByText(/outcome could not be confirmed/).count()).toBe(0);
      expect(await button("Revoke invitation").count()).toBe(0);
      await button("Review visitor list").click();
      await surface.getByRole("dialog").waitFor({ state: "hidden" });
      await expect.poll(() => button("Revoke").isEnabled()).toBe(true);
      expect(await gateway.getRequests(revoke)).toHaveLength(1);
      await button("Revoke").click();
      const unknown = await gateway.deferNext(revoke);
      await button("Revoke invitation").click();
      await gateway.waitForRequest(revoke, { after: unknown });
      await gateway.rejectDeferred(revoke, {
        code: "INVALID_REQUEST",
        message,
        details: { reason: "ambiguous_grant" },
      });
      await surface
        .getByRole("alert")
        .getByText(/outcome could not be confirmed/)
        .waitFor();
      expect(await button("Revoke invitation").isDisabled()).toBe(true);
      expect(await gateway.getRequests(revoke)).toHaveLength(2);
    });
  });
  it("retains editable invite fields only for a certified pre-write rejection", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      const gateway = await installNativePluginMockGateway(page, {
        ...scenario,
        operatorScopes: ["operator.admin"],
        methodResponses: {
          [list]: { ...inventory, counts: { ...inventory.counts, recorded: 0 }, grants: [] },
          [invite]: { ...invitation, outcome: "invited" },
        },
      });
      await page.goto(suite.server.baseUrl + "plugin?plugin=visitor-access&id=visitors");
      const surface = page.locator(".visitor-admin");
      const button = (name: string) => surface.getByRole("button", { name, exact: true });
      await button("Invite visitor").click();
      await surface.getByLabel("Invite by").selectOption("github");
      await surface.getByLabel("GitHub login").fill("missing");
      await surface.getByLabel("Days from now").fill("7");
      await surface.getByLabel("Note for the visitor").fill("Keep this note");
      const rejection = await gateway.deferNext(invite);
      await button("Create invitation").click();
      await gateway.waitForRequest(invite, { after: rejection });
      const message = "GitHub login missing was not found. Check the login and retry.";
      await gateway.rejectDeferred(invite, {
        code: "INVALID_REQUEST",
        message,
        details: { mutationAccepted: false },
      });
      await surface.getByRole("alert").getByText(message, { exact: true }).waitFor();
      expect(await button("Create invitation").isEnabled()).toBe(true);
      expect(await surface.getByLabel("Days from now").inputValue()).toBe("7");
      expect(await surface.getByLabel("Note for the visitor").inputValue()).toBe("Keep this note");
      await surface.getByLabel("GitHub login").fill("river");
      await gateway.setMethodResponse(list, inventory);
      await button("Create invitation").click();
      await surface.getByText("Invitation ready", { exact: true }).waitFor();
      const requests = await gateway.getRequests(invite);
      expect(requests).toHaveLength(2);
      expect(requests[1]?.params).toEqual({ github: "river", days: 7, note: "Keep this note" });
      await button("Invite visitor").click();
      await surface.getByLabel("Sign-in email").fill("other@example.test");
      const uncertain = await gateway.deferNext(invite);
      await button("Create invitation").click();
      await gateway.waitForRequest(invite, { after: uncertain });
      await gateway.rejectDeferred(invite, { code: "INVALID_REQUEST", message });
      await surface
        .getByRole("alert")
        .getByText(/outcome could not be confirmed/)
        .waitFor();
      expect(await button("Create invitation").isDisabled()).toBe(true);
    });
  });
  it("recovers a later-page grant without re-locking successful pagination", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      const secondCursor = "v1:" + "a".repeat(64) + ":1";
      const thirdCursor = "v1:" + "a".repeat(64) + ":2";
      const first = {
        ...inventory.grants[0],
        grantId: "128c0384-bab6-45f5-a2e6-80a0e9179d06",
        githubAccountId: 41,
      };
      const third = {
        ...inventory.grants[0],
        grantId: "827ed0b1-63b5-411b-b97c-4db201833d58",
        githubAccountId: 43,
      };
      const firstPage = {
        ...inventory,
        counts: { ...inventory.counts, recorded: 3 },
        grants: [first],
        nextCursor: secondCursor,
        omitted: 2,
      };
      const secondPage = {
        ...firstPage,
        grants: [inventory.grants[0]],
        nextCursor: thirdCursor,
        omitted: 1,
      };
      const thirdPage = { ...firstPage, grants: [third], nextCursor: null, omitted: 0 };
      const gateway = await installNativePluginMockGateway(page, {
        ...scenario,
        operatorScopes: ["operator.admin"],
        methodResponses: { [list]: firstPage, [renew]: { ...invitation, outcome: "renewed" } },
      });
      await page.goto(suite.server.baseUrl + "plugin?plugin=visitor-access&id=visitors");
      const surface = page.locator(".visitor-admin");
      const button = (name: string) => surface.getByRole("button", { name, exact: true });
      const row = surface.getByRole("article").filter({ hasText: "GitHub account 42" });
      await surface.getByRole("article").filter({ hasText: "GitHub account 41" }).waitFor();
      await gateway.setMethodResponse(list, secondPage);
      await button("Show more (2 remaining)").click();
      await row.getByRole("button", { name: "Renew", exact: true }).click();
      const deferred = await gateway.deferNext(renew);
      await button("Confirm renewal").click();
      await gateway.waitForRequest(renew, { after: deferred });
      await gateway.setMethodResponse(list, firstPage);
      await reconnectMockGateway(page, gateway);
      await surface
        .getByRole("alert")
        .getByText(/outcome could not be confirmed/)
        .waitFor();
      await button("Review visitor list").click();
      await surface.getByRole("dialog").waitFor({ state: "hidden" });
      await button("Show more (2 remaining)").waitFor();
      await expect.poll(() => button("Refresh").isEnabled()).toBe(true);
      expect(await button("Invite visitor").isDisabled()).toBe(true);
      expect(await row.count()).toBe(0);
      await gateway.setMethodResponse(list, {
        ...secondPage,
        grants: [{ ...inventory.grants[0], expiresAt: null }],
      });
      await button("Show more (2 remaining)").click();
      await row.getByText("No expiry", { exact: true }).waitFor();
      await expect
        .poll(() => row.getByRole("button", { name: "Renew", exact: true }).isEnabled())
        .toBe(true);
      await gateway.setMethodResponse(list, thirdPage);
      await button("Show more (1 remaining)").click();
      await surface
        .getByRole("article")
        .getByText(/GitHub account 43/)
        .waitFor();
      await expect
        .poll(() => row.getByRole("button", { name: "Renew", exact: true }).isEnabled())
        .toBe(true);
      expect(await gateway.getRequests(renew)).toHaveLength(1);
      await gateway.setMethodResponse(list, {
        ...firstPage,
        counts: { ...firstPage.counts, recorded: 2 },
        nextCursor: "v1:" + "b".repeat(64) + ":1",
        omitted: 1,
      });
      await button("Refresh").click();
      await button("Show more (1 remaining)").waitFor();
      await expect.poll(() => button("Refresh").isEnabled()).toBe(true);
      expect(await button("Invite visitor").isDisabled()).toBe(true);
      await gateway.setMethodResponse(list, {
        ...thirdPage,
        counts: { ...thirdPage.counts, recorded: 2 },
      });
      await button("Show more (1 remaining)").click();
      await surface
        .getByRole("article")
        .getByText(/GitHub account 43/)
        .waitFor();
      await expect.poll(() => button("Invite visitor").isEnabled()).toBe(true);
      expect(await row.count()).toBe(0);
      expect(await gateway.getRequests(renew)).toHaveLength(1);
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
        expect((await gateway.waitForRequest(renew)).params).toEqual({
          grantId,
          selectedRecipient: { githubAccountId: 42 },
          forever: true,
        });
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
        expect((await gateway.waitForRequest(revoke)).params).toEqual({
          grantId,
          selectedRecipient: { githubAccountId: 42 },
        });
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
