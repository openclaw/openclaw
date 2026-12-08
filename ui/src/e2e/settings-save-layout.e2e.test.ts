import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { sourceConfigSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Settings failure occupied space" });

suite.define(() => {
  it.each([
    { height: 844, short: false },
    { height: 500, short: true },
  ])(
    "keeps the last Settings action reachable above a failed save at $height px",
    async ({ height, short }) => {
      await suite.withPage(
        {
          viewport: { width: 390, height },
          hasTouch: true,
          colorScheme: "dark",
          reducedMotion: "reduce",
          serviceWorkers: "block",
        },
        async ({ page }) => {
          const gateway = await installMockGateway(page, {
            methodResponses: {
              "config.get": sourceConfigSnapshot(
                { plugins: { slots: { memory: "memory-core" } } },
                "settings-layout",
              ),
              "plugins.list": {
                plugins: [
                  {
                    id: "memory-core",
                    name: "OpenClaw Memory",
                    installed: true,
                    enabled: true,
                    state: "enabled",
                    kind: ["memory"],
                  },
                ],
                diagnostics: [],
                mutationAllowed: true,
              },
            },
          });
          await page.goto(`${suite.server.baseUrl}settings/memory/settings`);
          const engine = page.getByRole("combobox", { name: "Memory engine", exact: true });
          await expect.poll(() => engine.inputValue()).toBe("memory-core");
          await gateway.deferNext("config.set");
          await engine.selectOption("");
          const save = await gateway.waitForRequest("config.set");
          expect(save.params).toMatchObject({ baseHash: "settings-layout" });
          await expect
            .poll(() => page.locator("openclaw-settings-save-indicator").textContent())
            .toContain("Saving");
          await gateway.rejectDeferred("config.set", {
            code: "UNAVAILABLE",
            message: "Synthetic write rejected",
          });
          const card = page.locator(".settings-save-indicator--failure");
          const lastAction = page.getByRole("link", { name: /^Import memory/u });
          const main = page.locator("main.content");
          if (short) {
            await gateway.deferNext("config.set");
            await card.getByRole("button", { name: "Retry", exact: true }).click();
            await gateway.waitForRequest("config.set", { after: 1 });
            await expect.poll(() => card.getAttribute("aria-busy")).toBe("true");
            expect(
              await card.getByRole("button", { name: "Retry", exact: true }).isDisabled(),
            ).toBe(true);
            expect(
              await card.getByRole("button", { name: "Discard changes", exact: true }).isDisabled(),
            ).toBe(true);
            await gateway.rejectDeferred("config.set", {
              code: "UNAVAILABLE",
              message:
                "Synthetic failure. " + "Keep the file writable before retrying. ".repeat(80),
            });
            const reason = card.locator(".settings-save-indicator__reason");
            await expect.poll(() => reason.textContent()).toContain("Synthetic failure.");
            await reason.hover();
            await page.mouse.wheel(0, 500);
            await expect.poll(() => reason.evaluate((e) => e.scrollTop)).toBeGreaterThan(0);
          }
          await card.waitFor();
          await main.evaluate((e) => {
            e.scrollTop = e.scrollHeight;
          });
          const frame = await takeControlUiScreenshotFrame(page, main, [lastAction, card], {
            animations: "disabled",
            elements: [lastAction, card],
          });
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            await writeFile(
              path.join(suite.artifactDir, short ? "short.png" : "phone.png"),
              frame.png,
            );
          }
          expect(
            await lastAction.evaluate((e) => {
              const r = e.getBoundingClientRect();
              return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
            }),
          ).toBe(true);
          expect(await card.isVisible()).toBe(true);
          await lastAction.click();
          await expect.poll(() => new URL(page.url()).pathname).toBe("/memory-import");
        },
      );
    },
  );
});
