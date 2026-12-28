import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { createRfbRawFrame, installScriptedRfbServer } from "./desktop-rfb-test-support.ts";

const suite = createControlUiE2eSuite({
  name: "desktop cursor fallback",
  startServerBeforeBrowser: true,
});

const observe = {
  transport: "rfb",
  wsPath: "/desktop/observe?token=synthetic-cursor",
  expiresAtMs: 60_000,
  control: true,
};

function cursorFrame(visible: boolean): number[] {
  const size = visible ? 2 : 0;
  const frame = Buffer.alloc(16 + size * size * 4 + size);
  frame.writeUInt16BE(1, 2);
  frame.writeUInt16BE(size, 8);
  frame.writeUInt16BE(size, 10);
  frame.writeInt32BE(-239, 12);
  if (visible) {
    frame.fill(0xc0, 16 + size * size * 4);
  }
  return [...frame];
}

suite.define(() => {
  it("adds a fallback only during active control and keeps a visible server cursor", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        deferredMethods: ["environments.list", "desktop.observe"],
        featureMethods: ["desktop.observe", "environments.list"],
        methodResponses: { "desktop.observe": observe },
      });
      await page.goto(`${suite.server.baseUrl}focus/desktop/control/source/gateway`);
      await gateway.waitForRequest("environments.list");
      const peer = await installScriptedRfbServer(page, { autoFirstImage: false });
      await gateway.resolveDeferred("environments.list", {
        environments: [{ id: "gateway", type: "local", status: "available", desktop: true }],
      });
      const panel = page.locator("openclaw-desktop-panel");
      await gateway.waitForRequest("desktop.observe");
      await gateway.resolveDeferred("desktop.observe");
      const canvas = panel.locator(".desktop-surface canvas");
      const cursor = () => canvas.evaluate((element) => getComputedStyle(element).cursor);
      const connecting = panel.getByRole("status", {
        name: "Connecting to desktop…",
        exact: true,
      });
      await canvas.waitFor();
      await expect.poll(peer.events).toEqual(["authenticated:1"]);
      await expect.poll(cursor).toBe("none");
      await peer.send([createRfbRawFrame()]);
      await connecting.waitFor({ state: "hidden" });
      await expect.poll(cursor).toMatch(/^url\(/);
      const fallback = await cursor();

      await peer.send([cursorFrame(true)]);
      await expect.poll(cursor).not.toBe(fallback);
      expect(await cursor()).toMatch(/^url\(/);
      await peer.send([cursorFrame(false)]);
      await expect.poll(cursor).toBe(fallback);

      await gateway.setMethodResponse("desktop.observe", { ...observe, control: false });
      await panel.getByRole("button", { name: "Switch to view only", exact: true }).click();
      await expect.poll(peer.events).toContain("authenticated:2");
      await peer.send([createRfbRawFrame()]);
      await expect.poll(peer.events).toContain("closed:1");
      await connecting.waitFor({ state: "hidden" });
      await expect.poll(cursor).toBe("none");
    });
  });
});
