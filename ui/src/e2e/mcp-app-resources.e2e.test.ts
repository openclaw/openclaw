import fs from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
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

async function openResources(page: Page) {
  await page.getByRole("button", { name: "Add attachment", exact: true }).click();
  await page
    .getByRole("menuitem", { name: "App resources", exact: true })
    .and(page.locator('[data-value="open-resources"]'))
    .click();
  return page
    .getByRole("menu")
    .filter({ has: page.getByRole("searchbox", { name: "Search app resources" }) });
}

suite.define(() => {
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
      const dir =
        process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
          ? createControlUiE2eArtifactDir("resource-menu")
          : null;
      if (dir) {
        const loading = await takeControlUiScreenshotFrame(
          page,
          picker,
          [picker.getByRole("status")],
          { elements: [picker], animations: "disabled" },
        );
        await fs.writeFile(path.join(dir, "loading.png"), loading.elements[0]!.png);
      }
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
      if (dir) {
        await page.mouse.move(1, 1);
        const frame = await takeControlUiScreenshotFrame(page, composer, [search, row], {
          elements: [composer, picker],
          animations: "disabled",
        });
        await fs.writeFile(path.join(dir, "picker.png"), frame.png);
        await fs.writeFile(
          path.join(dir, "bounds.json"),
          JSON.stringify(frame.elements.map((element) => element.bounds)),
        );
      }
      await search.press("ArrowDown");
      await expect.poll(() => row.evaluate((el) => document.activeElement === el)).toBe(true);
      await row.press("Enter");
      const chip = composer.getByText("Dispatch reference.txt", { exact: true });
      await chip.waitFor();
      expect(await page.getByRole("searchbox", { name: "Search app resources" }).count()).toBe(0);
      await composer.getByRole("textbox").click();
      await page.mouse.move(1, 1);
      if (dir) {
        const frame = await takeControlUiScreenshotFrame(page, composer, [chip], {
          elements: [composer],
          animations: "disabled",
        });
        await fs.writeFile(path.join(dir, "attached.png"), frame.elements[0]!.png);
      }
      await composer.getByRole("button", { name: "Remove Dispatch reference.txt" }).click();
      await chip.waitFor({ state: "detached" });
    });
  });

  it("switches apps and retires results when discovery replaces their source", async () => {
    await suite.withPage({ viewport: { width: 400, height: 820 } }, async ({ page }) => {
      const sessionKey = "agent:main:resource-ownership";
      const gateway = await installMockGateway(page, {
        sessionKey,
        featureMethods: ["mcp.app.discover", "mcp.app.mention"],
        methodResponses: {
          "mcp.app.discover": { servers: [server("parts", "Parts"), server("manuals", "Manuals")] },
          "mcp.app.mention": { resources: [] },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const picker = await openResources(page);
      await picker.getByRole("searchbox").fill("dispatch");
      await picker.getByRole("menuitem", { name: "Parts" }).click();
      await page.getByRole("menuitem", { name: "Manuals" }).click();
      await expect
        .poll(async () => (await gateway.getRequests("mcp.app.mention")).at(-1)?.params)
        .toMatchObject({ serverName: "manuals", query: "dispatch" });
      const empty = picker.getByText("No resources match your search.");
      await empty.waitFor();
      const dir =
        process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
          ? createControlUiE2eArtifactDir("resource-menu-mobile")
          : null;
      if (dir) {
        const frame = await takeControlUiScreenshotFrame(page, picker, [empty], {
          elements: [picker],
          animations: "disabled",
        });
        await fs.writeFile(path.join(dir, "empty.png"), frame.elements[0]!.png);
      }
      await gateway.setMethodResponse("mcp.app.mention", {
        __mockError: { code: "UNAVAILABLE", message: "Fixture unavailable" },
      });
      await picker.getByRole("searchbox").fill("dispatch reference");
      const error = picker.getByRole("alert");
      await error.waitFor();
      expect(await error.textContent()).toBe("Couldn’t search this app.");
      if (dir) {
        const frame = await takeControlUiScreenshotFrame(page, picker, [error], {
          elements: [picker],
          animations: "disabled",
        });
        await fs.writeFile(path.join(dir, "error.png"), frame.elements[0]!.png);
      }
      await gateway.setMethodResponse("mcp.app.mention", { resources: [dispatch] });
      await picker.getByRole("menuitem", { name: "Retry" }).click();
      await picker.getByRole("menuitem", { name: "Dispatch reference" }).waitFor();
      await gateway.setMethodResponse("mcp.app.mention", { resources: [] });
      await gateway.setMethodResponse("mcp.app.discover", { servers: [server("parts", "Parts")] });
      await gateway.emitGatewayEvent("config.changed", {});
      await picker.getByText("No resources match your search.").waitFor();
      expect(await picker.getByRole("menuitem", { name: "Dispatch reference" }).count()).toBe(0);
      expect(await picker.getByRole("searchbox").inputValue()).toBe("dispatch reference");
      expect((await gateway.getRequests("mcp.app.mention")).at(-1)?.params).toMatchObject({
        serverName: "parts",
        query: "dispatch reference",
      });
    });
  });
});
