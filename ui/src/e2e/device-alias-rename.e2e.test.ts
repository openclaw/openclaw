import type { Page } from "playwright";
import { expect, it } from "vitest";
import { installMockGateway, waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI device alias rename mocked Gateway E2E",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) =>
    `Playwright Chromium is not installed or cannot start at ${executablePath}. Run \`pnpm --dir ui exec playwright install --with-deps chromium\`, or set OPENCLAW_UI_E2E_ALLOW_MISSING_CHROMIUM=1 only when intentionally skipping this lane.`,
});

function waitForPhase(page: Page, phase: string) {
  return page.waitForFunction(
    (expected) => window.openclawControlUi?.snapshot().gatewayPhase === expected,
    phase,
  );
}

const DEVICE_ID = "synthetic-office-workstation";

function pairedDevice(operatorLabel?: string) {
  return {
    deviceId: DEVICE_ID,
    displayName: "office-workstation.example.test",
    ...(operatorLabel ? { operatorLabel } : {}),
    roles: ["node", "operator"],
  };
}

suite.define(() => {
  it("keeps the full device ID clear of Close in rename and removal confirmations", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, hasTouch: true, reducedMotion: "reduce" },
      async ({ page }) => {
        const id = "dbca0716f009c12392b45fed723765ab".repeat(2);
        const gateway = await installMockGateway(page, {
          methodResponses: {
            "device.pair.list": { pending: [], paired: [{ deviceId: id, roles: ["operator"] }] },
            "node.list": { nodes: [] },
            "system-presence": [],
            "environments.list": { environments: [] },
            "exec.approvals.get": {
              exists: false,
              file: { version: 1 },
              hash: "inventory-fixture",
              path: "",
            },
          },
        });
        await page.goto(suite.server.baseUrl + "settings/devices");
        const row = page.locator(`details[data-device-id="${id}"]`);
        await row.locator(":scope > summary").tap();
        for (const action of ["Edit alias", "Remove…"]) {
          await row.getByRole("button", { name: action, exact: true }).tap();
          const dialog = page.locator("openclaw-modal-dialog").last();
          const heading = dialog.getByRole("heading").filter({ hasText: id });
          await heading.waitFor();
          const close = dialog.getByRole("button", { name: "Close", exact: true });
          const lastGlyph = await heading.evaluate((element) => {
            const text = document.createRange();
            text.selectNodeContents(element);
            return Math.max(...Array.from(text.getClientRects(), (line) => line.right));
          });
          expect(lastGlyph).toBeLessThan((await close.boundingBox())!.x);
          await close.tap();
          await dialog.waitFor({ state: "hidden" });
          expect(await row.getAttribute("open")).not.toBeNull();
        }
        expect(await gateway.getRequests("device.pair.remove")).toHaveLength(0);
      },
    );
  });

  it.each(["success", "failure"])(
    "can edit another device during removal (%s)",
    async (outcome) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const tablet = {
          deviceId: "workshop-tablet",
          displayName: "Workshop tablet",
          roles: [],
          tokens: [],
        };
        const desktop = pairedDevice();
        const gateway = await installMockGateway(page, {
          methodResponses: {
            "device.pair.list": { pending: [], paired: [tablet, desktop] },
            "node.list": { nodes: [] },
            "system-presence": [],
            "environments.list": { environments: [] },
          },
        });
        await page.goto(suite.server.baseUrl + "settings/devices");
        const row = (id: string) => page.locator(`details[data-device-id="${id}"]`);
        const a = row(tablet.deviceId);
        const b = row(desktop.deviceId);
        await a.locator(":scope > summary").click();
        await b.locator(":scope > summary").click();
        const removal = "device.pair.remove";
        const rename = "device.pair.rename";
        const before = await gateway.deferNext(removal);
        await a.getByRole("button", { name: "Remove…", exact: true }).click();
        const dialog = page.locator("openclaw-modal-dialog").last();
        await dialog.getByRole("button", { name: "Remove", exact: true }).click();
        expect((await gateway.waitForRequest(removal, { after: before })).params).toEqual({
          deviceId: tablet.deviceId,
        });
        const alias = { name: "Edit alias", exact: true };
        await expect.poll(() => a.getByRole("button", alias).isDisabled()).toBe(true);
        expect(await a.getByRole("button", { name: "Remove…", exact: true }).isDisabled()).toBe(
          true,
        );
        await b.getByRole("button", alias).click();
        const input = dialog.getByRole("textbox");
        await input.fill("Editing desk");
        expect(await dialog.getByRole("button", { name: "Save" }).isEnabled()).toBe(true);
        expect(await gateway.getRequests(rename)).toHaveLength(0);
        const remaining = outcome === "success" ? [desktop] : [tablet, desktop];
        if (outcome === "success") {
          await gateway.setMethodResponse("device.pair.list", { paired: remaining, pending: [] });
          await gateway.resolveDeferred(removal, { deviceId: tablet.deviceId });
          await a.waitFor({ state: "detached" });
        } else {
          await gateway.rejectDeferred(removal, { message: "Fixture removal declined" });
          await page.getByText("Fixture removal declined", { exact: true }).waitFor();
        }
        expect(await input.inputValue()).toBe("Editing desk");
        await gateway.setMethodResponse("device.pair.list", {
          paired: remaining.map((d) =>
            d.deviceId === DEVICE_ID ? pairedDevice("Editing desk") : d,
          ),
          pending: [],
        });
        await dialog.getByRole("button", { name: "Save" }).click();
        expect((await gateway.waitForRequest(rename)).params).toEqual({
          deviceId: DEVICE_ID,
          label: "Editing desk",
        });
        await b.locator(":scope > summary").getByText("Editing desk", { exact: true }).waitFor();
        expect(await gateway.getRequests(removal)).toHaveLength(1);
        expect(await gateway.getRequests(rename)).toHaveLength(1);
      });
    },
  );

  it("retries a rejected alias rename and retains unsaved edits until client replacement", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const rename = { deviceId: DEVICE_ID, label: "Office node" };
      const gateway = await installMockGateway(page, {
        methodResponses: {
          "device.pair.list": { pending: [], paired: [pairedDevice()] },
          "device.pair.rename": rename,
          "environments.list": { environments: [] },
          "exec.approvals.get": {
            exists: false,
            file: { agents: {}, defaults: {}, version: 1 },
            hash: "e2e",
            path: "/tmp/exec-approvals.json",
          },
          "node.list": { nodes: [] },
          "system-presence": [],
        },
      });

      await page.goto(`${suite.server.baseUrl}settings/devices`);
      await waitForControlUiRoute(page, { pathname: "/settings/devices", routeId: "devices" });

      const row = page.locator(".device-entry", { hasText: "office-workstation.example.test" });
      const openAlias = async (entry = row) => {
        // A row stays open through its own rename.
        if (!(await entry.evaluate((element) => (element as HTMLDetailsElement).open))) {
          await entry.locator(":scope > summary").click();
        }
        await entry.getByRole("button", { name: "Edit alias", exact: true }).click();
      };
      await row.waitFor();

      await openAlias();
      const dialog = page.locator("openclaw-modal-dialog").last();
      const input = dialog.locator('input[name="value"]');
      const save = dialog.getByRole("button", { name: "Save" });
      const submit = async (after: number) => {
        await save.click();
        const request = await gateway.waitForRequest("device.pair.rename", { after });
        expect(request.params).toEqual(rename);
      };
      await input.waitFor();
      await input.fill("Office node");
      const renamesBefore = await gateway.deferNext("device.pair.rename");
      await submit(renamesBefore);

      await gateway.rejectDeferred("device.pair.rename", { message: "Alias change rejected" });
      const failure = dialog.getByRole("alert");
      await failure.waitFor();
      expect(await failure.textContent()).toContain("Alias change rejected");
      expect(await input.inputValue()).toBe("Office node");
      expect(await save.isEnabled()).toBe(true);

      await submit(await gateway.deferNext("device.pair.rename"));
      // Publish the new list before releasing success so the refresh has no race.
      await gateway.setMethodResponse("device.pair.list", {
        pending: [],
        paired: [pairedDevice("Office node")],
      });
      await gateway.resolveDeferred("device.pair.rename", rename);

      await page
        .locator(".device-entry .settings-row__title", { hasText: "Office node" })
        .waitFor();
      await dialog.waitFor({ state: "hidden" });
      const renamedRow = page.locator(".device-entry", { hasText: "Office node" });
      await openAlias(renamedRow);
      await input.fill("Unsaved alias");
      const socketsBefore = await gateway.getSocketCount();
      const connectsBefore = await gateway.deferNext("connect");
      await gateway.closeLatest();
      await gateway.waitForRequest("connect", { after: connectsBefore });
      await waitForPhase(page, "reconnecting");
      expect(await dialog.isVisible()).toBe(true);
      expect(await input.inputValue()).toBe("Unsaved alias");
      expect(await input.isEditable()).toBe(true);
      await expect.poll(() => save.isEnabled()).toBe(false);
      expect(await renamedRow.isVisible()).toBe(true);

      await gateway.resolveDeferred("connect");
      await waitForPhase(page, "connected");
      await expect.poll(() => gateway.getSocketCount()).toBeGreaterThan(socketsBefore);
      await renamedRow.waitFor();
      expect(await input.inputValue()).toBe("Unsaved alias");
      await expect.poll(() => save.isEnabled()).toBe(true);
      expect(await gateway.getRequests("device.pair.rename")).toHaveLength(renamesBefore + 2);

      // A persisted pageshow replaces the client, retiring identity-scoped dialogs.
      const connectsBeforeReplacement = (await gateway.getRequests("connect")).length;
      await page.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
      });
      await gateway.waitForRequest("connect", { after: connectsBeforeReplacement });
      await dialog.waitFor({ state: "hidden" });
      await waitForPhase(page, "connected");
      await waitForControlUiRoute(page, { pathname: "/settings/devices", routeId: "devices" });
      await openAlias(renamedRow);
      expect(await input.inputValue()).toBe("Office node");
      expect(await gateway.getRequests("device.pair.rename")).toHaveLength(renamesBefore + 2);
    });
  });
});
