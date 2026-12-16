import assert from "node:assert/strict";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import { wizardNotFound } from "./model-setup-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI model provider login recovery",
  startServerBeforeBrowser: true,
});

const pasteStep = {
  done: false,
  status: "running",
  step: {
    id: "paste-callback",
    type: "text",
    executor: "client",
    message: "Address of the page your browser opened",
    externalUrl: "https://provider.example/sign-in",
  },
};

async function startSignIn(
  page: Page,
  replies: {
    next?: () => unknown;
    config?: () => unknown;
    providers?: () => unknown[];
    pluginEntry?: boolean;
  } = {},
) {
  await page.addInitScript(() => {
    window.open = () => null;
  });
  const config = replies.pluginEntry ? {} : { agents: { defaults: { model: "example/existing" } } };
  const configSnapshot = {
    config,
    sourceConfig: config,
    hash: "models-login-recovery",
    issues: [],
    raw: JSON.stringify(config),
    valid: true,
  };
  const gateway = await installMockGateway(
    page,
    {
      featureMethods: [...defaultControlUiFeatureMethods, "models.authLogin", "wizard.next"],
      methodResponses: {
        "models.authLogin": { done: false, status: "running" },
      },
    },
    {
      requestHandlers: {
        "wizard.next": () => replies.next?.() ?? pasteStep,
        "config.get": () => replies.config?.() ?? configSnapshot,
        "models.authStatus": () => ({
          ts: 1,
          providers: replies.providers?.() ?? [],
          providerCapabilities: [
            {
              provider: "example",
              apiKeySupported: false,
              quickApiKeySetup: false,
              loginOptions: [
                {
                  id: "example-browser",
                  brandId: "example",
                  label: "Example browser sign-in",
                  kind: "oauth",
                  featured: true,
                  ...(replies.pluginEntry
                    ? { pluginId: "example", groupLabel: "Example", requiresSetup: true }
                    : {}),
                },
              ],
            },
          ],
        }),
      },
    },
  );
  const pluginQuery = replies.pluginEntry ? "&plugin=example" : "";
  await page.goto(`${suite.server.baseUrl}settings/model-providers?connect=1${pluginQuery}`);
  if (replies.pluginEntry) {
    await page.getByRole("button", { name: "Example browser sign-in", exact: true }).click();
  } else {
    await page.locator('[data-models-catalog-provider="example"] button').click();
  }
  const login = await gateway.waitForRequest("models.authLogin");
  const params = login.params;
  assert(params && typeof params === "object" && "sessionId" in params);
  const paste = page.locator('openclaw-modal-dialog input[name="wizard-text"]');
  await paste.fill("http://127.0.0.1:1455/callback?code=typed");
  return { gateway, paste, sessionId: params.sessionId, params };
}

suite.define(() => {
  it("keeps the sign-in step and typed address after the socket reconnects", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const { gateway, paste, sessionId } = await startSignIn(page);
      const before = (await gateway.getRequests("wizard.next")).length;
      await gateway.closeLatest(1006, "browser left the tab");
      await expect
        .poll(async () => (await gateway.getRequests("wizard.next")).length)
        .toBeGreaterThan(before);
      await paste.waitFor();
      expect(await paste.inputValue()).toBe("http://127.0.0.1:1455/callback?code=typed");
      expect(await gateway.getRequests("models.authLogin")).toHaveLength(1);
      expect(await gateway.getRequests("wizard.cancel")).toHaveLength(0);
      expect((await gateway.getRequests("wizard.next")).at(-1)?.params).toEqual({ sessionId });
    });
  });

  it("reopens the sign-in step after the page reloads", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const { gateway, paste, sessionId } = await startSignIn(page);
      await page.reload();
      await paste.waitFor();
      await page
        .locator("openclaw-modal-dialog")
        .getByText("Example browser sign-in", { exact: false })
        .first()
        .waitFor();
      expect(await gateway.getRequests("models.authLogin")).toHaveLength(0);
      expect((await gateway.getRequests("wizard.next"))[0]?.params).toEqual({ sessionId });
    });
  });

  it("retains subscription-only routing when the sign-in option disappears on reload", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const modelRef = "anthropic/claude-test";
      let finished = false;
      const gateway = await installMockGateway(
        page,
        {
          featureMethods: [...defaultControlUiFeatureMethods, "models.authLogin", "wizard.next"],
          methodResponses: { "models.authLogin": { done: false, status: "running" } },
        },
        {
          requestHandlers: {
            "models.authStatus": () => ({
              ts: 1,
              providers: [],
              providerCapabilities: finished
                ? []
                : [
                    {
                      provider: "anthropic",
                      apiKeySupported: false,
                      quickApiKeySetup: false,
                      loginOptions: [
                        {
                          id: "anthropic/anthropic-cli",
                          brandId: "anthropic",
                          label: "Claude subscription",
                          kind: "oauth",
                          requiresSetup: true,
                          featured: true,
                        },
                      ],
                    },
                  ],
            }),
            "wizard.next": () =>
              finished
                ? {
                    done: true,
                    status: "done",
                    modelActivation: { modelRef, modelName: "Claude test" },
                  }
                : {
                    done: false,
                    status: "running",
                    step: {
                      id: "confirm",
                      type: "confirm",
                      executor: "client",
                      message: "Confirm Claude account",
                    },
                  },
          },
        },
      );
      await page.goto(`${suite.server.baseUrl}settings/model-providers`);
      await page.locator('[data-models-catalog-provider="anthropic"] button').click();
      await page
        .getByText("Confirm Claude account", { exact: false })
        .first()
        .waitFor({ timeout: 7000 });
      finished = true;
      await page.reload();
      await page.locator("[data-login-start-chat]").click({ timeout: 7000 });
      expect((await gateway.waitForRequest("sessions.create")).params).toMatchObject({
        model: modelRef,
        agentRuntime: "claude-cli",
        subscriptionOnly: true,
      });
      expect(await gateway.getRequests("models.authLogin")).toHaveLength(0);
    });
  });

  it("keeps a plugin sign-in from activating a default model after reload", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      let finished = false;
      const { gateway, paste, params } = await startSignIn(page, {
        pluginEntry: true,
        next: () => (finished ? { done: true, status: "done" } : pasteStep),
        providers: () =>
          finished
            ? [
                {
                  provider: "example",
                  displayName: "Example",
                  status: "ok",
                  profiles: [
                    {
                      profileId: "example:user",
                      type: "oauth",
                      status: "ok",
                      email: "user@example.com",
                    },
                  ],
                },
              ]
            : [],
      });
      expect(params).not.toHaveProperty("selectModel");
      await page.reload();
      await paste.fill("http://127.0.0.1:1455/callback?code=typed");
      finished = true;
      await page.getByText("Example connected", { exact: true }).waitFor({ timeout: 5000 });
      const account = page.locator(
        "openclaw-modal-dialog .model-setup-wizard__success-description",
      );
      await account.waitFor({ timeout: 5000 });
      expect(await account.textContent()).toBe("user@example.com");
      expect(await gateway.getRequests("models.authLogin")).toHaveLength(0);
    });
  });

  it("reopens the sign-in after a socket drop interrupts the reloaded page's restore", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      let holdConfig = false;
      const held = Promise.withResolvers<void>();
      const { gateway, paste } = await startSignIn(page, {
        config: () => {
          if (!holdConfig) {
            return undefined;
          }
          holdConfig = false;
          return held.promise;
        },
      });
      holdConfig = true;
      await page.reload();
      await expect.poll(() => holdConfig).toBe(false);
      await gateway.closeLatest(1006, "phone dropped the socket again");
      await paste.waitFor();
      expect(await gateway.getRequests("models.authLogin")).toHaveLength(0);
    });
  });

  it("says the sign-in ended when the reloaded page finds no session, once", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      let next: unknown = pasteStep;
      await startSignIn(page, { next: () => next });
      next = wizardNotFound;
      await page.reload();
      const dialog = page.locator("openclaw-modal-dialog");
      await dialog.getByText("This sign-in session ended.", { exact: false }).waitFor();
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      await page.reload();
      await page.locator("[data-models-catalog-provider]").first().waitFor();
      expect(await dialog.getByText("This sign-in session ended.").count()).toBe(0);
    });
  });
});
