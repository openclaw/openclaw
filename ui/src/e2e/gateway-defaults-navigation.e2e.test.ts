import { expect, it } from "vitest";
import { installMockGateway, waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Gateway command defaults navigation" });
const title = "Gateway command defaults";
const paired = Array.from({ length: 16 }, (_, index) => ({
  deviceId: `lab-device-${String(index + 1).padStart(2, "0")}`,
  displayName: `Lab workstation ${String(index + 1).padStart(2, "0")}`,
  roles: ["node"],
}));

suite.define(() => {
  it("takes the Security shortcut to the read-only defaults row below inventory", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 820 }, reducedMotion: "reduce" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          methodResponses: {
            "device.pair.list": { pending: [], paired },
            "node.list": { nodes: [] },
            "system-presence": [],
            "environments.list": { environments: [] },
            "exec.approvals.get": {
              exists: true,
              file: { version: 1 },
              hash: "display-fixture",
              path: "",
            },
          },
        });
        await page.goto(suite.server.baseUrl + "settings/security");
        await page.getByRole("button", { name: new RegExp(title) }).click();
        await waitForControlUiRoute(page, { pathname: "/settings/devices", routeId: "devices" });
        const section = page
          .locator(".settings-section")
          .filter({ has: page.locator("h2").filter({ hasText: /^Command approvals$/ }) });
        const row = section
          .locator(".settings-row")
          .filter({ has: page.getByText(title, { exact: true }) });
        await row.waitFor();
        await expect.poll(() => row.evaluate((el) => el === document.activeElement)).toBe(true);
        const box = (await row.boundingBox())!;
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height).toBeLessThanOrEqual(820);
        expect(await row.locator("button, input, select, textarea").count()).toBe(0);
        const targetUrl = page.url();
        expect(new URL(targetUrl).hash).toBe("#gateway-command-defaults");
        await page.getByRole("link", { name: "Devices", exact: true }).click();
        await expect.poll(() => new URL(page.url()).hash).toBe("");
        // Exercise the reveal boundary separately from the real first-arrival assertion above.
        await section.evaluate((el) => {
          el.setAttribute("hidden", "");
          el.style.display = "none";
        });
        expect(await row.isVisible()).toBe(false);
        await page.goBack();
        await row.evaluate(
          () =>
            new Promise<void>((resolve) => {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            }),
        );
        expect(await section.locator(":focus").count()).toBe(0);
        await section.evaluate((el) => {
          el.removeAttribute("hidden");
          el.style.removeProperty("display");
        });
        await expect.poll(() => row.evaluate((el) => el === document.activeElement)).toBe(true);
        expect(page.url()).toBe(targetUrl);
        await page.goBack();
        await waitForControlUiRoute(page, { pathname: "/settings/security", routeId: "security" });
        expect(await gateway.getRequests("config.set")).toHaveLength(0);
        expect(await gateway.getRequests("exec.approvals.set")).toHaveLength(0);
      },
    );
  });

  it("does not substitute host rules when the Gateway summary is absent", async () => {
    await suite.withPage({}, async ({ page }) => {
      const report = { exists: true, file: { version: 1 }, hash: "display-fixture", path: "" };
      const gateway = await installMockGateway(page, {
        methodResponses: {
          "node.list": {
            nodes: [
              {
                nodeId: "lab-node",
                displayName: "Lab node",
                commands: ["system.execApprovals.get", "system.execApprovals.set"],
              },
            ],
          },
          "exec.approvals.get": report,
          "exec.approvals.node.get": report,
        },
      });
      await page.goto(suite.server.baseUrl + "settings/security");
      await page.getByRole("button", { name: new RegExp(title) }).click();
      await waitForControlUiRoute(page, { pathname: "/settings/devices", routeId: "devices" });
      const summary = page.locator("#gateway-command-defaults");
      await expect.poll(() => summary.evaluate((el) => el === document.activeElement)).toBe(true);
      await page.getByRole("link", { name: "Devices", exact: true }).click();
      await expect.poll(() => new URL(page.url()).hash).toBe("");
      const commandApprovals = page.locator(".settings-section").filter({
        has: page.getByRole("heading", { name: "Command approvals", exact: true }),
      });
      const host = commandApprovals.getByRole("combobox", { name: "Device", exact: true });
      // This selects which synthetic report to display, without editing either report.
      await host.selectOption("lab-node");
      await summary.waitFor({ state: "detached" });
      const previousFocus = await page.evaluateHandle(() => document.activeElement);
      await page.goBack();
      await waitForControlUiRoute(page, { pathname: "/settings/devices", routeId: "devices" });
      expect(new URL(page.url()).hash).toBe("#gateway-command-defaults");
      expect(await host.inputValue()).toBe("lab-node");
      expect(await summary.count()).toBe(0);
      expect(await previousFocus.evaluate((el) => document.activeElement === el)).toBe(true);
      expect(await gateway.getRequests("exec.approvals.node.set")).toHaveLength(0);
    });
  });
});
