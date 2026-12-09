import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator } from "playwright";
import { expect, it } from "vitest";
import { takeControlUiViewportScreenshot } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Antigravity readiness in Models",
  startServerBeforeBrowser: true,
});
async function captureProviderProof(fileName: string, content: Locator) {
  if (process.env.OPENCLAW_UI_E2E_RECORD === "1") {
    await writeFile(
      path.join(suite.artifactDir, fileName),
      await takeControlUiViewportScreenshot(content.page(), content.page().locator(".shell"), [
        content,
      ]),
    );
  }
}

suite.define(() => {
  it.each(["ready", "catalog", "retry"] as const)(
    "renders Antigravity %s completion evidence",
    async (kind) => {
      await suite.withPage(
        { viewport: { width: 1280, height: 900 }, colorScheme: "light", reducedMotion: "reduce" },
        async ({ page }) => {
          const provider = "antigravity";
          const modelRef = provider + "/fixture-test-model";
          const completed = {
            done: true,
            status: "done",
            modelActivation: {
              modelRef,
              modelName: "Example Antigravity model",
              ...(kind === "catalog" ? { verification: "catalog" } : {}),
            },
          };
          const choice = (id: string, label: string, message: string) => ({
            done: false,
            status: "running",
            step: { id, type: "select", message, options: [{ value: id, label }] },
          });
          const gateway = await installMockGateway(
            page,
            {
              featureMethods: [
                ...defaultControlUiFeatureMethods,
                "acpx.agents.list",
                "models.authLogin",
                "openclaw.setup.runtime.start",
                "wizard.next",
                "sessions.create",
              ],
              methodResponses: {
                "acpx.agents.list": {
                  agents: [
                    {
                      id: "antigravity",
                      name: "Google Antigravity",
                      runtimeId: "acp-antigravity",
                      installation: "installed",
                      enabled: true,
                      signInCommand: "agy acp --login",
                    },
                  ],
                },
                "models.list": {
                  models: [],
                  providerOutcomes: [{ provider: "acp-antigravity", status: "auth-rejected" }],
                },
                "models.authStatus": {
                  ts: 1,
                  providers: [],
                  providerCapabilities: [
                    {
                      provider,
                      apiKeySupported: false,
                      quickApiKeySetup: false,
                      loginOptions: [
                        {
                          id: provider + "/antigravity-personal",
                          brandId: provider,
                          groupLabel: "Google Antigravity",
                          label: "Google Antigravity (personal)",
                          kind: "oauth",
                          featured: true,
                          requiresSetup: true,
                        },
                      ],
                    },
                  ],
                },
                "models.authLogin": { done: false, status: "running" },
                "openclaw.setup.runtime.start": { done: true, status: "done" },
                "wizard.next": completed,
                "sessions.create": {
                  key: "agent:main:antigravity-fixture",
                  entry: { sessionId: "fixture-session" },
                },
              },
            },
            kind === "retry"
              ? {
                  requestHandlers: {
                    "wizard.next": (params) => {
                      const answer =
                        params && typeof params === "object" && "answer" in params
                          ? params.answer
                          : undefined;
                      const value =
                        answer && typeof answer === "object" && "value" in answer
                          ? answer.value
                          : undefined;
                      if (value === "test") {
                        return completed;
                      }
                      if (value === "retry") {
                        return choice(
                          "test",
                          "Test model and finish",
                          "OpenClaw sends one short test prompt to Google, without tools or chat history. It may count toward this account’s usage.",
                        );
                      }
                      return choice(
                        "retry",
                        "Check again",
                        "You’re signed in, but Google Antigravity requires account verification. Resolve the requirement in Antigravity, then check again here. Your existing connection has not changed.",
                      );
                    },
                  },
                }
              : undefined,
          );
          await page.goto(suite.server.baseUrl + "settings/model-providers");
          await page.locator("[data-models-catalog-search]").fill("Antigravity");
          await page.locator('[data-models-catalog-provider="antigravity"] button').click();
          const login = await gateway.waitForRequest("models.authLogin");
          expect(login.params).toMatchObject({ authChoice: "antigravity/antigravity-personal" });
          const dialog = page.locator(".model-setup-wizard");
          if (kind === "retry") {
            const retry = dialog.getByRole("button", { name: "Check again", exact: true });
            await retry.waitFor();
            expect(await dialog.getByText(/requires account verification/).count()).toBe(1);
            await captureProviderProof("antigravity-verification-required.png", dialog);
            await retry.click();
            const test = dialog.getByRole("button", { name: "Test model and finish", exact: true });
            await test.waitFor();
            expect(await dialog.getByText(/one short test prompt/).count()).toBe(1);
            await captureProviderProof("antigravity-test-disclosure.png", dialog);
            await test.click();
            await gateway.waitForRequest("wizard.next", {
              match: { answer: { stepId: "test", value: "test" } },
            });
          }
          const description = dialog.locator(".model-setup-wizard__success-description");
          await expect
            .poll(() => description.textContent())
            .toBe(
              kind === "catalog"
                ? "Sign-in was saved and models were found. A first turn has not been verified."
                : "Example Antigravity model is ready for your agent.",
            );
          if (kind === "catalog") {
            expect(
              await dialog.locator(".model-setup-wizard__success-title").textContent(),
            ).not.toContain("is ready");
          }
          await captureProviderProof(
            kind === "retry"
              ? "antigravity-verified-ready.png"
              : kind === "catalog"
                ? "antigravity-after.png"
                : "antigravity-before.png",
            dialog,
          );
          if (kind === "ready") {
            await dialog.getByRole("button", { name: "Close", exact: true }).click();
            await page
              .locator('[data-installed-agent="antigravity"]')
              .getByRole("button", { name: "Sign in to Google Antigravity", exact: true })
              .click();
            const installedLogin = await gateway.waitForRequest("openclaw.setup.runtime.start");
            expect(installedLogin.params).toMatchObject({ runtimeId: "acp-antigravity" });
          }
          if (kind === "retry") {
            await dialog
              .getByRole("button", { name: "Start a new chat with Example Antigravity model" })
              .click();
            const created = await gateway.waitForRequest("sessions.create");
            expect(created.params).toMatchObject({ model: modelRef });
            expect(created.params).not.toHaveProperty("permissionMode");
          }
        },
      );
    },
  );
});
