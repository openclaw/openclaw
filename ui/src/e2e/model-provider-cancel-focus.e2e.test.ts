import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { sourceConfigSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Provider sign-in cancellation focus" });

suite.define(() => {
  it.each([
    [390, 844],
    [820, 1180],
    [1180, 820],
    [1440, 900],
  ])(
    "returns to the selected provider button after cancelling sign-in at %i × %i",
    async (width, height) => {
      await suite.withPage(
        {
          viewport: { width, height },
          hasTouch: width < 1440,
          isMobile: width === 390,
          reducedMotion: "reduce",
        },
        async ({ page }) => {
          const gateway = await installMockGateway(page, {
            models: [{ provider: "openai", id: "gpt-5.5", name: "GPT-5.5", available: true }],
            featureMethods: [
              ...defaultControlUiFeatureMethods,
              "models.authLogin",
              "wizard.next",
              "wizard.cancel",
            ],
            methodResponses: {
              "config.get": sourceConfigSnapshot(
                { agents: { defaults: { model: "openai/gpt-5.5" } } },
                "cancel-focus",
              ),
              "models.authStatus": {
                ts: 1,
                providers: [],
                providerCapabilities: ["north", "south"].map((region) => ({
                  provider: region,
                  apiKeySupported: region === "north",
                  quickApiKeySetup: region === "north",
                  loginOptions: [
                    {
                      id: region + "-browser",
                      brandId: region,
                      groupLabel: region === "north" ? "North Cloud" : "South Cloud",
                      label: "Sign in with browser",
                      kind: "oauth",
                      featured: true,
                    },
                  ],
                })),
              },
              "models.authLogin": { sessionId: "synthetic-login", done: false, status: "running" },
              "wizard.next": {
                done: false,
                status: "running",
                step: {
                  id: "code",
                  type: "text",
                  executor: "client",
                  message: "Enter the verification code.",
                  placeholder: "Verification code",
                },
              },
              "wizard.cancel": { done: true, status: "cancelled" },
            },
          });
          await page.goto(suite.server.baseUrl + "settings/model-providers?connect=1");
          const search = page.locator("[data-models-catalog-search]");
          await search.fill("South");
          const connect = page.getByRole("button", { name: "Connect: South Cloud", exact: true });
          await expect.poll(() => page.locator("[data-models-catalog-provider]").count()).toBe(1);
          await expect.poll(() => connect.isEnabled()).toBe(true);
          await connect.focus();
          expect(await connect.evaluate((element) => element === document.activeElement)).toBe(
            true,
          );
          await page.keyboard.press("Enter");
          await page.getByPlaceholder("Verification code").waitFor();
          expect((await gateway.waitForRequest("models.authLogin")).params).toMatchObject({
            authChoice: "south-browser",
            agentId: "main",
          });
          const wizard = page.locator(".model-provider-login__wizard .model-setup-wizard:visible");
          await wizard
            .locator("openclaw-modal-actions")
            .getByRole("button", { name: "Cancel", exact: true })
            .click();
          await wizard.waitFor({ state: "hidden" });
          await expect.poll(() => connect.isEnabled()).toBe(true);
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            const frame = await takeControlUiScreenshotFrame(
              page,
              page.locator("body"),
              [connect],
              { animations: "disabled" },
            );
            await writeFile(
              path.join(suite.artifactDir, "cancel-focus-" + width + ".png"),
              frame.png,
            );
          }
          await expect
            .poll(() => connect.evaluate((element) => element === document.activeElement))
            .toBe(true);
          await page.keyboard.press("Enter");
          await page.getByPlaceholder("Verification code").waitFor();
          expect(await gateway.getRequests("models.authLogin")).toHaveLength(2);
          expect(await gateway.getRequests("config.patch")).toHaveLength(0);
          await wizard
            .locator("openclaw-modal-actions")
            .getByRole("button", { name: "Cancel", exact: true })
            .click();
          await wizard.waitFor({ state: "hidden" });
          await search.fill("North");
          const nextConnect = page.getByRole("button", {
            name: "Connect: North Cloud",
            exact: true,
          });
          await expect.poll(() => nextConnect.isEnabled()).toBe(true);
          await nextConnect.focus();
          await page.keyboard.press("Enter");
          const picker = page.locator(".model-provider-login:visible");
          await picker.getByRole("heading", { name: "North Cloud", exact: true }).waitFor();
          await page.keyboard.press("Escape");
          await picker.waitFor({ state: "hidden" });
          await expect
            .poll(() => nextConnect.evaluate((element) => element === document.activeElement))
            .toBe(true);
        },
      );
    },
  );
});
