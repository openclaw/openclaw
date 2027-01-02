import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { sourceConfigSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { capability, loginOption } from "../test-helpers/model-providers.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { expandProvider } from "./model-providers.test-support.ts";
import {
  candidate,
  expectFocused,
  localPrepareOptions,
  makeDetection,
  runningStep,
  runningWizard,
  setupRpc as rpc,
} from "./model-setup-fixtures.test-support.ts";
import { installSetupGateway } from "./model-setup.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Provider sign-in cancellation focus" });

suite.define(() => {
  const entries = [
    "Settings",
    "API key",
    "subscription",
    "free",
    "local",
    "summary",
    "saved",
    "provider link",
  ] as const;
  it.each(
    entries.flatMap((entry) => {
      const exits = ["Escape", "outer"];
      if (entry === "API key" || entry === "subscription" || entry === "local") {
        exits.push("Back");
      }
      if (entry === "free" || entry === "summary") {
        exits.push("footer", "feedback Close");
      }
      return exits.map((exit) => ({ entry, exit }));
    }),
  )(
    "restores keyboard focus after opening from $entry and using $exit",
    async ({ entry, exit }) => {
      await suite.withPage(
        { viewport: { width: 820, height: 1000 }, reducedMotion: "reduce" },
        async ({ page }) => {
          const firstRun = entry !== "Settings" && entry !== "saved" && entry !== "provider link";
          const account = capability("example", {
            quickApiKeySetup: true,
            apiKeySupported: true,
            loginOptions: [loginOption("example/browser", "example", "Example sign-in", "oauth")],
            ...(firstRun
              ? {
                  freeStart: loginOption(
                    "example/free",
                    "example",
                    "Example free models",
                    "oauth",
                    {
                      free: true,
                    },
                  ),
                }
              : {}),
          });
          const gateway = await installSetupGateway(page, {
            featureMethods: [
              rpc.detect,
              rpc.activate,
              rpc.prepare,
              "models.authLogin",
              rpc.next,
              rpc.cancel,
              "wizard.status",
            ],
            methodResponses: {
              "models.authStatus": {
                ts: 1,
                providers:
                  entry === "saved"
                    ? [
                        {
                          provider: "example",
                          displayName: "Example",
                          profiles: [
                            {
                              profileId: "example:work",
                              type: "oauth",
                              status: "expired",
                              reasonCode: "refresh_failed",
                              displayName: "Work",
                            },
                          ],
                        },
                      ]
                    : [],
                providerCapabilities: [account],
              },
              [rpc.detect]: makeDetection({
                candidates:
                  entry === "summary"
                    ? [candidate("provider-auto:ollama", "Ollama", "ollama/example")]
                    : [],
                prepareOptions: localPrepareOptions(),
              }),
              [rpc.activate]: runningWizard(),
              "models.authLogin": runningWizard(),
              [rpc.next]:
                exit === "feedback Close"
                  ? {
                      done: true,
                      status: "error",
                      error: "Sign-in was declined",
                      activationRejection: {
                        disposition: "rejected-before-promotion",
                        status: "auth",
                      },
                    }
                  : runningStep("code", "text", "Confirm your account"),
              [rpc.cancel]: { status: "cancelled" },
              "wizard.status": { status: "cancelled" },
            },
          });
          await page.goto(
            suite.server.baseUrl +
              "settings/model-providers" +
              (firstRun ? "?firstRun=1" : entry === "provider link" ? "?provider=example" : ""),
          );
          const add = page.locator("[data-models-add-provider]");
          const question = page.locator("[data-models-how-to-start]");
          const trigger =
            entry === "summary"
              ? page.locator('[data-candidate-kind="provider-auto:ollama"] button')
              : entry === "saved"
                ? (await expandProvider(page, "example")).locator("[data-models-sign-in-again]")
                : entry === "Settings" || entry === "provider link"
                  ? add
                  : question.getByRole("button").filter({
                      hasText:
                        entry === "subscription"
                          ? "Yes, use my subscription"
                          : entry === "free"
                            ? "No, start free"
                            : entry === "local"
                              ? "Run a model on this computer"
                              : "I have an API key",
                    });
          await expect.poll(() => trigger.isEnabled()).toBe(true);
          await trigger.focus();
          await expectFocused(trigger);
          if (entry === "summary") {
            await trigger.evaluate((element) =>
              window.addEventListener(
                "click",
                () => {
                  if (element instanceof HTMLElement) {
                    element.blur();
                  }
                },
                { once: true },
              ),
            );
          }
          await page.keyboard.press("Enter");
          const dialog = page.getByRole("dialog");
          await dialog.waitFor();
          if (exit === "feedback Close") {
            await dialog.getByRole("alert").filter({ hasText: "Sign-in was declined" }).waitFor();
            await expect
              .poll(() => dialog.evaluate((el) => el.contains(document.activeElement)))
              .toBe(true);
          } else if (entry === "summary" || entry === "free") {
            await expectFocused(dialog.locator('input[name="wizard-text"]'));
          } else if (entry === "saved") {
            await expectFocused(dialog.locator("[data-models-login-choice] button").first());
          } else {
            const search = dialog.getByRole("searchbox");
            await expectFocused(search);
            if (entry === "provider link") {
              expect(await search.inputValue()).toBe("example");
            }
            if (entry === "local") {
              expect(
                await dialog
                  .getByRole("tab", { name: "Local models" })
                  .getAttribute("aria-selected"),
              ).toBe("true");
            }
          }
          if (exit === "Escape") {
            await page.keyboard.press("Escape");
          } else {
            const control =
              exit === "Back"
                ? dialog.locator("[data-models-start-back]")
                : exit === "footer" || exit === "feedback Close"
                  ? dialog.locator("openclaw-modal-actions").getByRole("button", {
                      name: exit === "footer" ? "Cancel" : "Close",
                      exact: true,
                    })
                  : dialog.locator(
                      ".model-provider-flow__close:visible, [data-models-catalog] .oc-dialog__close:visible",
                    );
            await control.focus();
            await expectFocused(control);
            await page.keyboard.press("Enter");
          }
          await dialog.waitFor({ state: "hidden" });
          await expectFocused(trigger);
          if (entry === "free" || entry === "summary") {
            expect(await gateway.getRequests(rpc.cancel)).toHaveLength(
              exit === "feedback Close" ? 0 : 1,
            );
          }
        },
      );
    },
  );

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
