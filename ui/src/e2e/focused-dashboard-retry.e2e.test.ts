import { expect, it } from "vitest";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { board } from "./chat-layout-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "focused dashboard retry" });

suite.define(() => {
  it("retries the same dashboard in place after an initial read failure", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
      async ({ page }) => {
        const sessionKey = "agent:main:dashboard:12345678-90ab-cdef-1234-567890abcdef";
        const row = {
          ...createControlUiSessionRow(sessionKey, "Calibration", 1),
          boardFace: "dashboard",
        };
        const gateway = await installMockGateway(page, {
          sessionKey,
          featureMethods: [...defaultControlUiFeatureMethods, "board.get"],
          methodResponses: {
            "sessions.list": { count: 1, sessions: [row], defaults: {}, path: "", ts: 1 },
            "sessions.resolve": {
              ok: true,
              key: sessionKey,
              agentId: "main",
              boardFace: "dashboard",
            },
            "board.get": {
              __mockError: {
                code: "UNAVAILABLE",
                message: "Dashboard data is temporarily offline",
              },
            },
          },
        });
        await page.goto(new URL("focus/dashboard/main/12345678", suite.server.baseUrl).href);
        const dashboard = page.getByRole("main", { name: "Session dashboard" });
        const alert = dashboard.getByRole("alert");
        await alert.waitFor();
        expect(await alert.textContent()).toContain("Dashboard data is temporarily offline");
        const failureUrl = page.url();
        const retry = dashboard.getByRole("button", { name: "Retry", exact: true });
        await retry.waitFor({ timeout: 3_500 });
        expect(await gateway.getRequests("board.get")).toHaveLength(1);
        const after = await gateway.deferNext("board.get");
        await retry.focus();
        await page.keyboard.press("Enter");
        expect((await gateway.waitForRequest("board.get", { after })).params).toEqual({
          sessionKey,
          agentId: "main",
        });
        await gateway.resolveDeferred("board.get", board(sessionKey));
        await dashboard.locator(".board-empty").waitFor();
        expect(await dashboard.getByRole("alert").count()).toBe(0);
        expect(await gateway.getRequests("board.get")).toHaveLength(2);
        expect(page.url()).toBe(failureUrl);
        await expect
          .poll(() => dashboard.evaluate((element) => document.activeElement === element))
          .toBe(true);
      },
    );
  });
});
