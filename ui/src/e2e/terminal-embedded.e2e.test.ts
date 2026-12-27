import { expect, it } from "vitest";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { nativeAuth, terminalSession } from "./workspace-terminal.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "embedded terminal document",
  startServerBeforeBrowser: true,
});

suite.define(() => {
  it("preserves keyboard state and respects bracketed paste in the touch terminal", async () => {
    await suite.withPage(
      {
        serviceWorkers: "block",
        hasTouch: true,
        viewport: { width: 402, height: 730 },
        permissions: ["clipboard-read", "clipboard-write"],
      },
      async ({ page }) => {
        await nativeAuth(page);
        const sessionId = "touch-shell";
        const gateway = await installMockGateway(page, {
          terminalEnabled: true,
          featureMethods: ["terminal.open"],
          methodResponses: {
            "terminal.list": { sessions: [] },
            "terminal.open": terminalSession(sessionId),
            "terminal.input": { ok: true },
          },
        });
        await page.goto(`${suite.server.baseUrl}focus/terminal`);
        await gateway.waitForRequest("terminal.open");
        await page.locator(".tabstrip-tab.is-live").waitFor();
        const canvas = page.locator(".tp-host canvas");
        await canvas.tap();
        const terminalFocused = () =>
          page.locator(".tp-host").evaluate((host) => host.contains(document.activeElement));
        const returnKey = page.getByRole("button", { name: "Return", exact: true });
        await page.locator(".tp-host textarea").evaluate((input) => input.blur());
        const paste = page.getByRole("button", { name: "Paste", exact: true });
        const block = "echo\tone\n\necho two\n";
        await page.evaluate((text) => navigator.clipboard.writeText(text), block);
        await paste.tap();
        await gateway.waitForRequest("terminal.input");
        for (const direction of ["left", "right", "up", "down"]) {
          await page.getByRole("button", { name: `Move cursor ${direction}` }).tap();
        }
        await returnKey.tap();
        expect(await terminalFocused()).toBe(false);
        await canvas.tap();
        expect(await terminalFocused()).toBe(true);
        await page.setViewportSize({ width: 402, height: 390 });
        await page.locator("html[data-shell-keyboard]").waitFor();
        const enableModes = "\x1b[?2004h\x1b[?1h";
        await gateway.emitGatewayEvent("terminal.data", {
          sessionId,
          seq: enableModes.length,
          data: enableModes,
        });
        const cursorUp = page.getByRole("button", { name: "Move cursor up" });
        for (const control of [paste, returnKey, cursorUp]) {
          const mouseDownCanceled = await control.evaluate((button) => {
            const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
            button.dispatchEvent(event);
            return event.defaultPrevented;
          });
          expect(mouseDownCanceled, "iOS can move focus despite a canceled pointerdown").toBe(true);
          await control.tap();
          expect(await page.locator(".tp-host textarea:focus").count()).toBe(1);
        }
        await page.evaluate(() => navigator.clipboard.writeText("before\x03after"));
        await paste.tap();
        await page.getByText(/Paste blocked/).waitFor();
        await page.evaluate(() => {
          Object.defineProperty(navigator, "clipboard", { value: undefined });
        });
        await paste.tap();
        await page.getByText(/Check clipboard access/).waitFor();
        await page.evaluate(() => {
          Object.defineProperty(window, "isSecureContext", { value: false });
        });
        await paste.tap();
        await page.getByText(/Open the Control UI over HTTPS/).waitFor();
        await expect
          .poll(async () =>
            (await gateway.getRequests("terminal.input")).map((request) => request.params),
          )
          .toEqual(
            [
              block,
              "\x1b[D",
              "\x1b[C",
              "\x1b[A",
              "\x1b[B",
              "\r",
              `\x1b[200~${block}\x1b[201~`,
              "\r",
              "\x1bOA",
            ].map((data) => ({
              sessionId,
              data,
            })),
          );
        expect(await terminalFocused()).toBe(true);
      },
    );
  });

  it("returns from an unavailable focused terminal", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}dashboards`);
      await page.locator("openclaw-app-shell").waitFor();
      await page.goto(`${suite.server.baseUrl}?view=terminal`);

      await page.waitForURL(`${suite.server.baseUrl}focus/terminal`);
      expect(await page.locator("openclaw-app-shell").count()).toBe(0);
      expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();

      await page.getByText("The terminal is unavailable.", { exact: true }).waitFor();
      const back = page.getByRole("button", { name: "Back", exact: true });
      await back.waitFor();
      await back.click();
      await page.waitForURL(`${suite.server.baseUrl}dashboards`);
    });
  });

  it("fences an SW-less stale build before it can restore an ownerless terminal", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const gatewayUrl = suite.server.baseUrl.replace(/^http/u, "ws");
      await nativeAuth(page, "native-build-identity-token", gatewayUrl);
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "terminal.open"],
        serverBuildId: "replacement-build",
        awaitInitialRoster: false,
        terminalEnabled: true,
      });

      expect((await page.goto(`${suite.server.baseUrl}chat`))?.status()).toBe(200);
      const firstConnect = await gateway.waitForRequest("connect");
      expect(firstConnect.params).toMatchObject({ client: { buildId: "e2e" } });
      await page.waitForFunction(
        () =>
          JSON.parse(sessionStorage.getItem("openclaw.controlUi.staleChunkReloadBuildId") ?? "null")
            ?.buildId === "replacement-build",
      );
      await page.getByText("OpenClaw was updated", { exact: true }).waitFor();

      expect(await gateway.getRequests("terminal.open")).toHaveLength(0);
      expect(await page.locator("openclaw-terminal-panel").count()).toBe(0);
    });
  });

  it("renders only the terminal with a tab-attached close control while native auth connects", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      await nativeAuth(page, "native-terminal-token");
      const gateway = await installMockGateway(page, {
        deferredMethods: ["connect"],
        featureMethods: [...defaultControlUiFeatureMethods, "terminal.open"],
        methodResponses: {
          "terminal.list": { sessions: [] },
          "terminal.open": terminalSession("terminal-e2e"),
        },
        terminalEnabled: true,
      });

      const response = await page.goto(`${suite.server.baseUrl}focus/terminal`);
      expect(response?.status()).toBe(200);
      const connect = await gateway.waitForRequest("connect");

      expect(connect.params).toMatchObject({ auth: { token: "native-terminal-token" } });
      expect(await page.locator("openclaw-login-gate").count()).toBe(0);
      await page.locator("openclaw-terminal-panel").waitFor({ state: "attached" });

      await gateway.resolveDeferred("connect");
      const terminalOpen = await gateway.waitForRequest("terminal.open");
      expect(terminalOpen.params).toMatchObject({
        cols: expect.any(Number),
        rows: expect.any(Number),
      });
      const closeControlMetrics = await page
        .locator("openclaw-terminal-panel")
        .locator(".tabstrip-tab__close")
        .evaluate((close) => {
          const header = close.closest<HTMLElement>(".tp-header");
          const tab = close.previousElementSibling;
          if (!header) {
            throw new Error("Terminal close control must stay inside the tab header");
          }
          if (!(tab instanceof HTMLElement) || !tab.matches('[role="tab"]')) {
            throw new Error("Terminal close control must follow a rendered tab surface");
          }
          const headerBounds = header.getBoundingClientRect();
          const closeBounds = close.getBoundingClientRect();
          const tabBounds = tab.getBoundingClientRect();
          return {
            centerOffset: Math.abs(
              closeBounds.top +
                closeBounds.height / 2 -
                (headerBounds.top + headerBounds.height / 2),
            ),
            closeInset: tabBounds.right - closeBounds.right,
            height: closeBounds.height,
            width: closeBounds.width,
          };
        });
      expect(closeControlMetrics.closeInset).toBeGreaterThanOrEqual(-0.5);
      expect(closeControlMetrics.width).toBe(28);
      expect(closeControlMetrics.height).toBe(28);
      expect(closeControlMetrics.centerOffset).toBeLessThanOrEqual(0.5);
      const closeControl = page.locator("openclaw-terminal-panel").locator(".tabstrip-tab__close");
      expect(await closeControl.getAttribute("aria-label")).toBe("Close terminal session: bash");
      await closeControl.click();
      const terminalClose = await gateway.waitForRequest("terminal.close");
      expect(terminalClose.params).toEqual({ sessionId: "terminal-e2e" });
    });
  });
});
