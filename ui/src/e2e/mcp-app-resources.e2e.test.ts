import type { Page } from "playwright";
import { expect, it } from "vitest";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Composer app resources" });
const server = (serverName: string, label: string) => ({
  serverName,
  label,
  entrypoints: [],
  mentionTool: "search",
});
const dispatch = {
  type: "resource_link",
  uri: "file:///manuals/dispatch.txt",
  name: "dispatch",
  title: "Dispatch reference",
};

async function openResources(page: Page, activate: "click" | "tap" = "click") {
  await page.getByRole("button", { name: "Add attachment", exact: true })[activate]();
  const resources = page
    .getByRole("menuitem", { name: "Add from an app", exact: true })
    .and(page.locator('[data-value="open-resources"]'));
  await resources[activate]();
  return page.getByRole("menu").filter({ has: page.getByRole("searchbox", { name: "Search" }) });
}

suite.define(() => {
  it("keeps the app catalog off Chat boot when discovery is unavailable", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const catalog = controlUiE2eBuiltModuleRequest("ui/src/components/mcp-app-catalog.tsx");
      const requests: string[] = [];
      page.on("request", (request) => {
        if (catalog.test(request.url())) {
          requests.push(request.url());
        }
      });
      const sessionKey = "agent:main:no-discovery";
      await installMockGateway(page, { sessionKey, featureMethods: [] });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await page.getByRole("button", { name: "Add attachment", exact: true }).click();
      await page.getByRole("menuitem", { name: "Skills", exact: true }).waitFor();
      expect(requests).toEqual([]);
    });
  });

  it("searches from the attachment menu and adds the selected reference to the draft", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const sessionKey = "agent:main:resource-ownership";
      const gateway = await installMockGateway(page, {
        sessionKey,
        featureMethods: ["mcp.app.discover", "mcp.app.mention"],
        methodResponses: {
          "mcp.app.discover": { servers: [server("manuals", "Manuals")] },
          "mcp.app.mention": { resources: [dispatch] },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await gateway.setMethodDelay("mcp.app.mention", "forever");
      const picker = await openResources(page);
      const search = picker.getByRole("searchbox");
      await search.fill("dispatch");
      await expect
        .poll(async () => (await gateway.getRequests("mcp.app.mention")).at(-1)?.params)
        .toEqual({
          sessionKey,
          agentId: "main",
          serverName: "manuals",
          query: "dispatch",
        });
      // Closing the menu leaves the admitted request and the draft query intact.
      await page.getByRole("button", { name: "Add attachment", exact: true }).click();
      await picker.waitFor({ state: "hidden" });
      await openResources(page);
      expect(await search.inputValue()).toBe("dispatch");
      await gateway.setMethodDelay("mcp.app.mention", null);
      const row = picker.getByRole("menuitem", { name: "Dispatch reference", exact: true });
      await row.waitFor();
      expect(await gateway.getRequests("mcp.app.mention", { query: "dispatch" })).toHaveLength(1);
      expect(await picker.getByText("file://", { exact: false }).count()).toBe(0);
      expect(await picker.getByRole("menuitem", { name: "Manuals" }).count()).toBe(0);
      const composer = page
        .locator(".agent-chat__input")
        .filter({ has: page.getByRole("button", { name: "Add attachment", exact: true }) });
      await search.press("ArrowDown");
      await expect.poll(() => row.evaluate((el) => document.activeElement === el)).toBe(true);
      await row.press("Enter");
      const chip = composer.getByText("Dispatch reference.txt", { exact: true });
      await chip.waitFor();
      expect(await page.getByRole("searchbox", { name: "Search" }).count()).toBe(0);
      await composer.getByRole("button", { name: "Remove Dispatch reference.txt" }).click();
      await chip.waitFor({ state: "detached" });
      // A completed search can go stale on the same app between visits.
      await gateway.setMethodResponse("mcp.app.mention", { resources: [] });
      await openResources(page);
      await picker.getByText("No resources match your search.").waitFor();
    });
  });

  it("switches apps and retires results when discovery replaces their source", async () => {
    const longName = "Production documentation, stage drawings and engineering references";
    await suite.withPage(
      { viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true },
      async ({ page }) => {
        const sessionKey = "agent:main:resource-ownership";
        const gateway = await installMockGateway(page, {
          sessionKey,
          featureMethods: ["mcp.app.discover", "mcp.app.mention"],
          methodResponses: {
            "mcp.app.discover": {
              servers: [
                server("parts", longName),
                ...Array.from({ length: 12 }, (_, i) => server("library-" + i, "Library " + i)),
                server("manuals", "Manuals"),
              ],
            },
            "mcp.app.mention": { resources: [] },
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const picker = await openResources(page, "tap");
        await picker.getByRole("searchbox").fill("dispatch");
        const source = picker.getByRole("menuitem", { name: longName });
        const bounds = (await source.boundingBox())!;
        // A long label once put the source selector's arrow outside a narrow phone.
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(320);
        await source.tap({ position: { x: bounds.width - 6, y: bounds.height / 2 } });
        await page.getByRole("menuitem", { name: "Manuals", exact: true }).tap();
        await expect
          .poll(() => picker.getByRole("searchbox").evaluate((el) => el === document.activeElement))
          .toBe(false);
        await expect
          .poll(async () => (await gateway.getRequests("mcp.app.mention")).at(-1)?.params)
          .toMatchObject({ serverName: "manuals", query: "dispatch" });
        const empty = picker.getByText("No resources match your search.");
        await empty.waitFor();
        await gateway.setMethodResponse("mcp.app.mention", {
          __mockError: { code: "UNAVAILABLE", message: "Fixture unavailable" },
        });
        await picker.getByRole("searchbox").fill("dispatch reference");
        const error = picker.getByRole("alert");
        await error.waitFor();
        expect(await error.textContent()).toBe("Couldn’t search this app.");
        await gateway.setMethodResponse("mcp.app.mention", { resources: [dispatch] });
        await picker.getByRole("menuitem", { name: "Retry" }).tap();
        await picker.getByRole("menuitem", { name: "Dispatch reference" }).waitFor();
        await gateway.setMethodResponse("mcp.app.mention", { resources: [] });
        await picker.getByRole("menuitem", { name: "Manuals" }).tap();
        await page.getByRole("menuitem", { name: longName }).waitFor();
        await gateway.setMethodResponse("mcp.app.discover", {
          servers: [server("parts", "Parts")],
        });
        await gateway.emitGatewayEvent("config.changed", {});
        await picker.getByText("No resources match your search.").waitFor();
        expect(await picker.getByRole("menuitem", { name: "Dispatch reference" }).count()).toBe(0);
        expect(await picker.getByRole("searchbox").inputValue()).toBe("dispatch reference");
        expect((await gateway.getRequests("mcp.app.mention")).at(-1)?.params).toMatchObject({
          serverName: "parts",
          query: "dispatch reference",
        });
        await picker.getByRole("menuitem", { name: "Add from an app", exact: true }).tap();
        await page.getByRole("menuitem", { name: "Skills", exact: true }).waitFor();
        await page.locator('[data-value="open-resources"]').tap();
        const openPanel = page.locator(".agent-chat__capability-menu-panel:popover-open");
        await picker.getByRole("button", { name: "Close", exact: true }).tap();
        await openPanel.waitFor({ state: "hidden" });
        await openResources(page, "tap");
        const grabber = picker.locator(".picker-select__grabber");
        await grabber.tap({ trial: true });
        const box = (await grabber.boundingBox())!;
        const touch = await page.context().newCDPSession(page);
        await touch.send("Input.synthesizeScrollGesture", {
          x: box.x + box.width / 2,
          y: box.y + box.height / 2,
          yDistance: 160,
          gestureSourceType: "touch",
        });
        await touch.detach();
        await openPanel.waitFor({ state: "hidden" });
        await gateway.setMethodResponse("mcp.app.mention", { resources: [dispatch] });
        await openResources(page, "tap");
        await picker.getByRole("menuitem", { name: "Dispatch reference" }).waitFor();
      },
    );
  });
});
