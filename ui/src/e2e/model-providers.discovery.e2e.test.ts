import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { sourceConfigSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway, reconnectMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { capability, loginOption } from "../test-helpers/model-providers.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import {
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";
import * as setup from "./model-setup-fixtures.test-support.ts";
import { installSetupGateway, openModelSetup } from "./model-setup.test-support.ts";

const rpc = setup.setupRpc;
const suite = createControlUiE2eSuite({
  name: "Models discovery credential recovery",
  startServerBeforeBrowser: true,
});

async function settleCatalog(page: import("playwright").Page) {
  const dialog = page.locator('dialog.oc-modal-dialog[data-phase="open"]');
  await dialog.waitFor();
  await dialog.evaluate(async (element) => {
    await document.fonts.ready;
    await Promise.all(element.getAnimations().map((animation) => animation.finished));
  });
}

suite.define(() => {
  it.each([400, 820, 1280].flatMap((width) => [false, true].map((found) => ({ width, found }))))(
    "keeps first-run provider actions stationary at $width px when discovery settles (found: $found)",
    async ({ width, found }) => {
      await suite.withPage(
        { viewport: { width, height: 900 }, reducedMotion: "reduce" },
        async ({ page }) => {
          const gateway = await installSetupGateway(page, {
            featureMethods: [rpc.detect, rpc.activate, "models.authLogin"],
            deferredMethods: [rpc.detect],
            methodResponses: {
              "models.authStatus": {
                ts: 1,
                providers: [],
                providerCapabilities: [
                  capability("example", {
                    quickApiKeySetup: true,
                    freeStart: loginOption(
                      "example/free",
                      "example",
                      "Example free models",
                      "oauth",
                      { free: true },
                    ),
                  }),
                ],
              },
              [rpc.detect]: setup.makeDetection({
                candidates: found
                  ? [setup.candidate("provider-auto:ollama", "Ollama", "ollama/example")]
                  : [],
              }),
            },
          });
          await page.goto(suite.server.baseUrl + "settings/model-providers?firstRun=1");
          await gateway.waitForRequest(rpc.detect);
          const add = page.locator("[data-models-add-provider]");
          const refresh = page.locator(".model-providers__refresh-button");
          const actions = async () => {
            await page.evaluate(async () => {
              await document.fonts.ready;
            });
            return Promise.all(
              [add, refresh].map(async (action) => {
                await expect.poll(() => action.isEnabled()).toBe(true);
                const box = await action.boundingBox();
                expect(box).not.toBeNull();
                return box;
              }),
            );
          };
          const capture = async (state: string) => {
            if (width === 820 && !found) {
              await writeFile(
                path.join(suite.artifactDir, "first-run-" + state + ".png"),
                await page.screenshot({ animations: "disabled" }),
              );
            }
          };
          await add.waitFor();
          await page.locator(".model-providers__loading").waitFor();
          const before = await actions();
          await capture("pending");
          await gateway.resolveDeferred(rpc.detect);
          await page
            .locator(
              found
                ? '[data-candidate-kind="provider-auto:ollama"] button'
                : "[data-models-how-to-start] button",
            )
            .first()
            .waitFor();
          await page.locator(".model-providers__loading").waitFor({ state: "hidden" });
          await capture("settled");
          expect(await actions()).toEqual(before);
        },
      );
    },
  );

  it.each([400, 820, 1280])(
    "holds enabled controls through late account, local and reconnect events at %i px",
    async (width) => {
      await suite.withPage({ viewport: { width, height: 900 } }, async ({ page }) => {
        const accounts = {
          ts: 2,
          providers: [],
          providerCapabilities: [
            capability("openai", { quickApiKeySetup: true }),
            capability("anthropic", { quickApiKeySetup: true }),
          ],
        };
        const detected = setup.makeDetection({
          prepareOptions: setup.localPrepareOptions().filter((option) => option.id === "llama-cpp"),
        });
        const gateway = await installSetupGateway(page, {
          featureMethods: [rpc.detect, rpc.prepare],
          deferredMethods: [rpc.detect],
          methodResponses: {
            "models.authStatus": {
              __mockError: { code: "UNAVAILABLE", message: "Inventory unavailable" },
            },
            [rpc.detect]: detected,
          },
        });
        await openModelSetup(page, suite.server.baseUrl);
        const catalog = page.locator("[data-models-catalog]");
        const accountRetry = catalog.getByRole("button", { name: "Retry: Providers", exact: true });
        const scanRetry = catalog.getByRole("button", { name: "Retry: Local models", exact: true });
        await accountRetry.waitFor();
        await gateway.waitForRequest(rpc.detect);
        await settleCatalog(page);
        const boxes = () =>
          catalog.locator("button:enabled").evaluateAll((buttons) =>
            Object.fromEntries(
              buttons
                .filter((button) => button.checkVisibility({ visibilityProperty: true }))
                .map((button) => {
                  const { x, y, width: buttonWidth, height } = button.getBoundingClientRect();
                  return [
                    button
                      .closest("[data-models-catalog-provider]")
                      ?.getAttribute("data-models-catalog-provider") ??
                      button.getAttribute("aria-label") ??
                      button.textContent,
                    [x, y, buttonWidth, height],
                  ];
                }),
            ),
          );
        const stable = async (name: string, change: () => Promise<void>) => {
          const before = await boxes();
          expect(Object.keys(before).length).toBeGreaterThan(0);
          await change();
          await settleCatalog(page);
          const after = await boxes();
          for (const id of Object.keys(before)) {
            if (id.startsWith("account:") || id in after) {
              expect.soft(after[id], name + ": " + id).toEqual(before[id]);
            }
          }
        };
        const local = catalog.locator('[data-prepare-choice="llama-cpp"]');
        await stable("both sources unavailable", async () => {
          await gateway.rejectDeferred(rpc.detect, {
            code: "UNAVAILABLE",
            message: "Local scan failed",
          });
          await catalog.getByRole("alert").filter({ hasText: "Local scan failed" }).waitFor();
          expect(await accountRetry.isEnabled()).toBe(true);
          expect(await scanRetry.isVisible()).toBe(true);
        });
        await stable("local results", async () => {
          const reads = await gateway.deferNext(rpc.detect);
          await scanRetry.click();
          await gateway.waitForRequest(rpc.detect, { after: reads });
          await gateway.resolveDeferred(rpc.detect, detected);
          await local.waitFor();
          expect(await accountRetry.isEnabled()).toBe(true);
          expect(await gateway.getRequests("models.authStatus")).toHaveLength(1);
        });
        await stable("account retry fails", async () => {
          await gateway.deferNext("models.authStatus");
          await accountRetry.click();
          await gateway.waitForRequest("models.authStatus", { after: 1 });
          await gateway.rejectDeferred("models.authStatus", {
            code: "UNAVAILABLE",
            message: "Inventory still unavailable",
          });
          await expect.poll(() => accountRetry.isEnabled()).toBe(true);
        });
        await stable("accounts arrive", async () => {
          await gateway.setMethodResponse("models.authStatus", accounts);
          await accountRetry.click();
          await catalog.locator('[data-models-catalog-provider="account:openai"]').waitFor();
          await local.waitFor();
        });
        const check = catalog.getByRole("button", { name: "Check again", exact: true });
        expect(Object.keys(await boxes())).toEqual(
          expect.arrayContaining(["account:openai", "account:anthropic"]),
        );
        await stable("empty detection", async () => {
          await gateway.deferNext(rpc.detect);
          await check.click();
          await gateway.waitForRequest(rpc.detect, { after: 2 });
          await gateway.resolveDeferred(rpc.detect, setup.makeDetection({}));
          await local.waitFor({ state: "hidden" });
          await expect.poll(() => check.isEnabled()).toBe(true);
        });
        await stable("failed detection", async () => {
          await gateway.deferNext(rpc.detect);
          await check.click();
          await gateway.waitForRequest(rpc.detect, { after: 3 });
          await gateway.rejectDeferred(rpc.detect, {
            code: "UNAVAILABLE",
            message: "Could not scan local models",
          });
          await catalog.getByRole("alert").waitFor();
        });
        await stable("local retry", async () => {
          await scanRetry.click();
          await local.waitFor();
        });
        await stable("reconnect", async () => {
          await reconnectMockGateway(page, gateway);
          await gateway.waitForRequest(rpc.detect, { after: 5 });
          await local.waitFor();
          await expect.poll(() => check.isEnabled()).toBe(true);
        });
      });
    },
  );

  it.each([true, false])(
    "does not activate a prepared model before an explicit switch (prepared ref: %s)",
    async (preparedRef) => {
      await suite.withPage(
        setup.setupContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" }),
        async ({ page }) => {
          const current = "openai/gpt-5";
          const local = "ollama/example-local";
          const kind = "provider-auto:ollama";
          const initial = setup.makeDetection({
            setupComplete: true,
            configuredModel: current,
            prepareOptions: setup.localPrepareOptions().filter(({ id }) => id === "ollama"),
          });
          const gateway = await installSetupGateway(page, {
            agentModel: current,
            models: [{ id: "gpt-5", name: "GPT-5", provider: "openai", available: true }],
            featureMethods: [rpc.detect, rpc.prepare, rpc.activate, rpc.next],
            deferredMethods: [rpc.prepare],
            methodResponses: {
              [rpc.detect]: initial,
              [rpc.activate]: setup.activated(local),
            },
          });
          await openModelSetup(page, suite.server.baseUrl);
          await page.locator('button[data-prepare-choice="ollama"]').click();
          await gateway.waitForRequest(rpc.prepare);
          await gateway.setMethodResponse(rpc.detect, {
            ...initial,
            candidates: [setup.candidate(kind, "Ollama", local, { brandId: "ollama" })],
          });
          await gateway.resolveDeferred(rpc.prepare, {
            done: true,
            status: "done",
            ...(preparedRef ? { preparedModelRef: local } : {}),
          });
          const use = page.locator(`button[data-candidate-kind="${kind}"]`);
          expect(await use.getAttribute("aria-label")).toBe(`Test & use for this agent: ${local}`);
          expect(
            await page.locator('[data-models-catalog-provider^="candidate:"]').textContent(),
          ).toContain("Test & use for this agent");
          await use.waitFor();
          expect(await gateway.getRequests(rpc.activate)).toHaveLength(0);

          await use.click();
          expect((await gateway.waitForRequest(rpc.activate)).params).toMatchObject({
            agentId: "main",
            kind,
            modelRef: local,
          });
          await page.getByRole("heading", { name: "Model verified" }).waitFor();
        },
      );
    },
  );

  it.each(["key", "picker", "retry"] as const)(
    "keeps local setup available after the account form fails: %s",
    async (mode) => {
      const picker = mode === "picker";
      const width = picker ? 400 : mode === "key" ? 820 : 1280;
      await suite.withPage(
        { viewport: { width, height: 900 }, reducedMotion: "reduce" },
        async ({ page }) => {
          const login = controlUiE2eBuiltModuleRequest(
            "ui/src/pages/model-providers/login-view.tsx",
          );
          let requests = 0;
          const release = Promise.withResolvers<void>();
          await page.route(login, async (route) => {
            requests++;
            await release.promise;
            await route.abort("failed");
          });
          const gateway = await installSetupGateway(page, {
            featureMethods: [rpc.detect, rpc.prepare],
            deferredMethods: [rpc.prepare],
            methodResponses: {
              "config.get": sourceConfigSnapshot({}, "account-form"),
              "models.authStatus": {
                ts: 1,
                providers: [],
                providerCapabilities: [
                  capability("ollama", {
                    apiKeySupported: true,
                    quickApiKeySetup: true,
                    loginOptions: picker
                      ? [loginOption("ollama/browser", "ollama", "Sign in", "oauth")]
                      : [],
                  }),
                ],
              },
              [rpc.detect]: setup.makeDetection({
                prepareOptions: setup.localPrepareOptions().filter(({ id }) => id === "ollama"),
              }),
            },
          });
          await page.goto(suite.server.baseUrl + "settings/model-providers");
          await page.locator("[data-models-add-provider]").click();
          const dialog = page.getByRole("dialog");
          const search = dialog.getByRole("searchbox");
          const alert = dialog
            .getByRole("alert")
            .filter({ hasText: "Couldn’t complete the request" });
          await search.waitFor();
          expect(requests).toBe(0);
          await search.fill("ollama");
          const local = dialog.locator('[data-prepare-choice="ollama"]');
          await local.waitFor();
          const account = dialog.locator('[data-models-catalog-provider="account:ollama"] button');
          const capture = async (name: string) => {
            if (mode === "key") {
              await writeFile(
                path.join(suite.artifactDir, name + ".png"),
                await page.screenshot({ animations: "disabled", caret: "hide" }),
              );
            }
          };
          await capture("independent-catalog");
          const footer = dialog.locator("openclaw-modal-actions:visible");
          const close = footer.getByRole("button", { name: "Close", exact: true });
          let before;
          try {
            await account.click();
            await setup.expectFocused(close);
            before = await close.boundingBox();
            expect(before).not.toBeNull();
            await capture("account-load-pending");
          } finally {
            release.resolve();
          }
          await alert.waitFor();
          expect(requests).toBe(1);
          const retry = footer.getByRole("button", { name: "Retry: Add an account", exact: true });
          await setup.expectFocused(retry);
          expect(await close.boundingBox()).toEqual(before);
          const message = await alert.boundingBox();
          expect(message!.y + message!.height).toBeLessThanOrEqual(before!.y);
          await capture("account-load-failure");
          if (mode === "retry") {
            await page.unroute(login);
            await retry.click();
            await setup.expectFocused(
              dialog.locator('[data-models-key-dialog] input[type="password"]'),
            );
            await page.keyboard.press("Escape");
          } else if (picker) {
            await page.keyboard.press("Escape");
          } else {
            await close.click();
          }
          await search.waitFor();
          expect(await search.inputValue()).toBe("ollama");
          await setup.expectFocused(account);
          await dialog.getByRole("tab", { name: "Local models", exact: true }).click();
          await local.click();
          await gateway.waitForRequest(rpc.prepare);
          expect(await gateway.getRequests(rpc.detect)).toHaveLength(1);
          expect(requests).toBe(1);
        },
      );
    },
  );

  it.each([false, true])(
    "keeps accounts usable through a failed setup owner download (first run: %s)",
    async (firstRun) => {
      await suite.withPage(
        { viewport: { width: 820, height: 900 }, reducedMotion: "reduce" },
        async ({ page }) => {
          const owner = controlUiE2eBuiltModuleRequest(
            "ui/src/pages/model-setup/model-setup-owner.ts",
          );
          const release = Promise.withResolvers<void>();
          let requested = false;
          await page.route(owner, async (route) => {
            requested = true;
            await release.promise;
            await route.abort("failed");
          });
          const gateway = await installSetupGateway(page, {
            featureMethods: [rpc.detect],
            methodResponses: {
              "config.get": sourceConfigSnapshot({}, "setup-owner"),
              "models.authStatus": {
                ts: 1,
                providers: [],
                providerCapabilities: [
                  capability("openai", { apiKeySupported: true, quickApiKeySetup: true }),
                ],
              },
              [rpc.detect]: setup.makeDetection({ prepareOptions: setup.localPrepareOptions() }),
            },
          });
          const add = page.locator("[data-models-add-provider]");
          const search = page.locator("[data-models-catalog-search]");
          const account = page.locator('[data-models-catalog-provider="account:openai"] button');
          try {
            await page.goto(
              suite.server.baseUrl + "settings/model-providers" + (firstRun ? "?firstRun=1" : ""),
              { waitUntil: "domcontentloaded" },
            );
            if (firstRun) {
              await expect.poll(() => requested).toBe(true);
            }
            await expect.poll(() => add.isVisible()).toBe(true);
            expect(await page.locator(".model-providers__refresh-button").isEnabled()).toBe(true);
            await add.click();
            await expect.poll(() => requested).toBe(true);
            await expect.poll(() => search.isVisible()).toBe(true);
            await search.fill("openai");
            await expect.poll(() => account.isEnabled()).toBe(true);
            expect(await gateway.getRequests(rpc.detect)).toHaveLength(0);
          } finally {
            release.resolve();
          }
          const retry = page
            .getByRole("dialog")
            .getByRole("button", { name: "Retry: Local models", exact: true });
          await retry.waitFor();
          expect(await search.inputValue()).toBe("openai");
          await account.click();
          await page.locator('[data-models-key-dialog] input[type="password"]').waitFor();
          await page.keyboard.press("Escape");
          await retry.waitFor();
          await page.unroute(owner);
          await retry.click();
          await gateway.waitForRequest(rpc.detect);
          await page.locator(".model-provider-catalog__refresh:enabled").waitFor();
          expect(await gateway.getRequests(rpc.detect)).toHaveLength(1);
          expect(await search.inputValue()).toBe("openai");
          expect(await account.isEnabled()).toBe(true);
        },
      );
    },
  );

  it("names the discovery action and dialog while the setup module loads", async () => {
    await suite.withPage({ viewport: { width: 390, height: 844 } }, async ({ page }) => {
      const held = await holdModuleResponse(
        page,
        controlUiE2eBuiltModuleRequest("ui/src/pages/model-setup/model-setup-page.tsx"),
      );
      await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}settings/model-providers`);
      const discover = page.locator("[data-models-add-provider]");
      expect((await discover.textContent())?.trim()).toBe("+ Add provider");
      await discover.click();
      await held.request;
      await expect
        .poll(() => page.getByRole("dialog", { name: "Add a provider", exact: true }).isVisible())
        .toBe(true);
    });
  });

  it.each([400, 820, 1280])(
    "reports a discovery load failure once without moving controls at %i px",
    async (width) => {
      await suite.withPage({ viewport: { width, height: 900 } }, async ({ page }) => {
        const module = controlUiE2eBuiltModuleRequest(
          "ui/src/pages/model-setup/model-setup-page.tsx",
        );
        const catalogModule = controlUiE2eBuiltModuleRequest(
          "ui/src/pages/model-providers/provider-catalog.tsx",
        );
        const loginModule = controlUiE2eBuiltModuleRequest(
          "ui/src/pages/model-providers/login-view.tsx",
        );
        const editorModule = controlUiE2eBuiltModuleRequest(
          "ui/src/lib/config/runtime-config-editor.ts",
        );
        const fetched: string[] = [];
        page.on("request", (request) => {
          if (editorModule.test(request.url())) {
            fetched.push("editor");
          }
          if (loginModule.test(request.url())) {
            fetched.push("login");
          }
          if (catalogModule.test(request.url())) {
            fetched.push("catalog");
          }
          if (module.test(request.url())) {
            fetched.push("setup");
          }
        });
        const failSetup = Promise.withResolvers<void>();
        await page.route(module, async (route) => {
          await failSetup.promise;
          await route.abort("failed");
        });
        const gateway = await installSetupGateway(page, {
          featureMethods: [rpc.detect],
          methodResponses: {
            "config.get": sourceConfigSnapshot({}, "models-entry"),
            "models.authStatus": {
              ts: 1,
              providers: [],
              providerCapabilities: [capability("openai", { quickApiKeySetup: true })],
            },
            [rpc.detect]: setup.makeDetection({ setupComplete: true }),
          },
        });
        await page.goto(suite.server.baseUrl + "settings/model-providers");
        const discover = page.locator("[data-models-add-provider]");
        await discover.waitFor();
        expect(fetched).toEqual([]);
        expect(await gateway.getRequests(rpc.detect)).toHaveLength(0);
        expect(await gateway.getRequests("openclaw.setup.options")).toHaveLength(0);
        await discover.click();
        const account = page.locator('[data-models-catalog-provider="account:openai"] button');
        await account.waitFor();
        await settleCatalog(page);
        expect(await account.isEnabled()).toBe(true);
        await expect.poll(() => fetched.toSorted()).toEqual(["catalog", "setup"]);
        const beforeFailure = await account.boundingBox();
        expect(beforeFailure).not.toBeNull();
        failSetup.resolve();
        const error = /Couldn’t complete the request/u;
        const toast = page.locator("openclaw-toast-host .app-toast").filter({ hasText: error });
        await expect.poll(() => toast.count()).toBe(1);
        await page.getByRole("button", { name: "Retry: Local models", exact: true }).waitFor();
        expect(await account.boundingBox()).toEqual(beforeFailure);
        expect(await page.locator(".callout.danger").filter({ hasText: error }).count()).toBe(0);
        expect(await page.getByRole("dialog", { name: "Add a provider" }).count()).toBe(1);
        await page.locator("[data-models-catalog-search]").waitFor();
        expect(await discover.isEnabled()).toBe(true);
        expect(await gateway.getRequests(rpc.detect)).toHaveLength(0);
        const failed = await takeControlUiScreenshotFrame(page, page.locator(".shell"), [toast], {
          animations: "disabled",
        });
        await writeFile(
          path.join(suite.artifactDir, "recovery-module-error-" + width + ".png"),
          failed.png,
        );
        const catalog = page.locator("[data-models-catalog]");
        const search = catalog.getByRole("searchbox");
        await search.fill("llama");
        const local = catalog.getByRole("tab", { name: "Local models", exact: true });
        await local.click();
        const retry = catalog.getByRole("button", { name: "Retry: Local models", exact: true });
        await retry.waitFor();
        await page.unroute(module);
        await retry.click();
        await gateway.waitForRequest(rpc.detect);
        await catalog.getByText("No providers match your search.", { exact: true }).waitFor();
        expect(await retry.count()).toBe(0);
        expect(await search.inputValue()).toBe("llama");
        expect(await local.getAttribute("aria-selected")).toBe("true");
        expect(await gateway.getRequests(rpc.detect)).toHaveLength(1);
        await page.getByRole("button", { name: "Close provider setup", exact: true }).click();
        await expect.poll(() => page.getByRole("dialog").count()).toBe(0);
        await discover.click();
        await page.locator("[data-models-catalog-search]").waitFor();
        await gateway.waitForRequest(rpc.detect, { after: 1 });
        expect(await gateway.getRequests(rpc.detect)).toHaveLength(2);
        expect(await page.getByRole("dialog").count()).toBe(1);
        expect(await toast.count()).toBe(1);
      });
    },
  );

  it.each([
    { kind: "auth", loseAccess: false },
    { kind: "prepare", loseAccess: false },
    { kind: "auth", loseAccess: true },
    { kind: "prepare", loseAccess: true },
  ] as const)(
    "preserves the embedded $kind owner across reconnect (access lost: $loseAccess)",
    async ({ kind, loseAccess }) => {
      await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
        const startMethod = rpc[kind];
        const gateway = await installSetupGateway(page, {
          featureMethods: [rpc.detect, startMethod, rpc.next, rpc.cancel, "wizard.status"],
          methodResponses: {
            [rpc.detect]: setup.makeDetection({
              setupComplete: true,
              authOptions: [
                { id: "setup-only", label: "Setup account", kind: "oauth", featured: true },
              ],
              prepareOptions: [
                { id: "ollama", brandId: "ollama", label: "Ollama", actionLabel: "Set up model" },
              ],
            }),
            [startMethod]: setup.runningWizard(),
            [rpc.next]: setup.runningStep("account", "text", "Setup account name"),
            [rpc.cancel]: { status: "cancelled" },
            "wizard.status": { status: "cancelled" },
          },
        });
        await page.goto(suite.server.baseUrl + "settings/model-providers");
        await page.locator("[data-models-add-provider]").click();
        const choice = kind === "auth" ? "setup-only" : "ollama";
        await page.locator(`button[data-${kind}-choice="${choice}"]`).click();
        const started = await gateway.waitForRequest(startMethod);
        const input = page.locator('input[name="wizard-text"]');
        await input.fill("Draft account");
        const embedded = await page.locator("openclaw-model-setup-page").elementHandle();
        const nextCount = (await gateway.getRequests(rpc.next)).length;
        if (loseAccess) {
          await gateway.setOperatorScopes(["operator.read"]);
        }
        await reconnectMockGateway(page, gateway);
        expect(await embedded!.evaluate((element) => element.isConnected)).toBe(true);
        if (loseAccess) {
          expect(await input.count()).toBe(0);
          expect(await gateway.getRequests(rpc.next)).toHaveLength(nextCount);
        } else {
          const resumed = await gateway.waitForRequest(rpc.next, { after: nextCount });
          expect(resumed.params).toEqual(
            started.params && typeof started.params === "object" && "sessionId" in started.params
              ? { sessionId: started.params.sessionId }
              : null,
          );
          await expect.poll(() => input.isEnabled()).toBe(true);
          expect(await input.inputValue()).toBe("Draft account");
        }
        expect(await gateway.getRequests(rpc.cancel)).toHaveLength(0);
        expect(await gateway.getRequests(startMethod)).toHaveLength(1);
      });
    },
  );
});
