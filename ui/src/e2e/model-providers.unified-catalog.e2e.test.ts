import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { sourceConfigSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { capability } from "../test-helpers/model-providers.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import * as setup from "./model-setup-fixtures.test-support.ts";
import { installSetupGateway } from "./model-setup.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Unified provider catalog" });
const providers = [
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "openrouter",
  "github-copilot",
  "xai",
];
const detection = setup.makeDetection({
  setupComplete: true,
  prepareOptions: [
    ...setup.localPrepareOptions(),
    {
      id: "llama-cpp-existing-server",
      brandId: "llama-cpp",
      label: "Existing llama-server",
      actionLabel: "Existing llama-server",
    },
    { id: "llama-app", brandId: "llama-app", label: "Llama", actionLabel: "Connect Llama" },
  ],
  authOptions: [
    {
      id: "custom-api-key",
      brandId: "custom",
      label: "Custom compatible endpoint",
      kind: "custom",
      featured: false,
    },
    { id: "local-install", brandId: "llmman", label: "llmman", kind: "install", featured: false },
    {
      id: "hosted-install",
      brandId: "hosted-example",
      label: "Hosted Example",
      kind: "install",
      featured: false,
    },
  ],
  manualProviders: [{ id: "local-key", brandId: "vllm", label: "vLLM access" }],
});

suite.define(() => {
  it.each(
    [false, true].flatMap((retry) =>
      (["cancel first", "verification first", "cancel timeout"] as const).map((order) => ({
        retry,
        order,
      })),
    ),
  )(
    "cancels first-model verification while the local scan is held (retry: $retry, $order)",
    async ({ retry, order }) => {
      await suite.withPage(
        { viewport: { width: 820, height: 900 }, reducedMotion: "reduce" },
        async ({ page }) => {
          const { detect, activate, cancel, next: wizardNext } = setup.setupRpc;
          const gateway = await installSetupGateway(page, {
            featureMethods: [detect, activate, cancel, wizardNext, "models.authSetApiKey"],
            deferredMethods: [detect, activate],
            methodResponses: {
              "config.get": sourceConfigSnapshot({}, "first-key"),
              "models.authStatus": {
                ts: 1,
                providers: [],
                providerCapabilities: [
                  capability("ollama-cloud", {
                    groupId: "ollama",
                    quickApiKeySetup: true,
                    apiKeySupported: true,
                  }),
                ],
              },
              "models.authSetApiKey": {
                provider: "ollama-cloud",
                profileId: "ollama-cloud:manual",
              },
              "openclaw.setup.options": setup.makeDetection({}),
              [detect]: setup.makeDetection({}),
              [activate]: { done: true, status: "cancelled" },
              [cancel]: { status: "cancelled" },
            },
          });
          await page.goto(suite.server.baseUrl + "settings/model-providers");
          await page.locator("[data-models-add-provider]").click();
          await gateway.waitForRequest(detect);
          const search = page.getByRole("searchbox");
          await search.fill("ollama");
          await page.getByRole("button", { name: "Test & use: Ollama Cloud", exact: true }).click();
          await page
            .locator('[data-models-key-dialog] input[type="password"]')
            .fill("synthetic-test-value");
          await page.getByRole("button", { name: "Save provider", exact: true }).click();
          const started = await gateway.waitForRequest(activate);
          const params = started.params;
          if (!params || typeof params !== "object" || !("sessionId" in params)) {
            throw new Error("First-model verification must have a session");
          }
          const dialog = page.getByRole("dialog");
          await dialog
            .getByText("API key saved. Cancel stops verification without removing the key.", {
              exact: true,
            })
            .waitFor();
          let sessionId = params.sessionId;
          if (retry) {
            await gateway.resolveDeferred(activate, {
              done: true,
              status: "error",
              error: "The check timed out.",
            });
            await dialog
              .getByText("API key saved. Cancel stops verification without removing the key.", {
                exact: true,
              })
              .waitFor({ state: "hidden" });
            await writeFile(
              path.join(suite.artifactDir, "saved-check-timeout.png"),
              await page.screenshot({ animations: "disabled", caret: "hide" }),
            );
            expect(
              await dialog
                .getByText("API key saved, but the check didn’t finish.", { exact: false })
                .isVisible(),
            ).toBe(true);
            const after = await gateway.deferNext(activate);
            await dialog
              .getByRole("button", { name: "Test & use for this agent", exact: true })
              .click();
            const next = (await gateway.waitForRequest(activate, { after })).params;
            if (!next || typeof next !== "object" || !("sessionId" in next)) {
              throw new Error("Retried verification must have a session");
            }
            expect(next.sessionId).not.toBe(params.sessionId);
            expect(next).toMatchObject({ kind: "saved-auth:ollama-cloud%3Amanual" });
            sessionId = next.sessionId;
          } else {
            await writeFile(
              path.join(suite.artifactDir, "cancel-check.png"),
              await page.screenshot({ animations: "disabled", caret: "hide" }),
            );
          }
          if (order === "cancel timeout") {
            await gateway.deferNext(wizardNext);
            await gateway.resolveDeferred(activate, { done: false, status: "running", sessionId });
            expect((await gateway.waitForRequest(wizardNext)).params).toMatchObject({ sessionId });
          }
          await gateway.deferNext(cancel);
          const cancelButton = dialog.getByRole("button", { name: "Cancel", exact: true });
          await cancelButton.click();
          expect((await gateway.waitForRequest(cancel)).params).toEqual({ sessionId });
          if (order === "cancel timeout") {
            await gateway.rejectDeferred(cancel, { message: "Cancel request timed out." });
            await dialog.getByText(/Couldn’t confirm cancellation/u).waitFor();
            await expect.poll(() => cancelButton.isEnabled()).toBe(true);
            expect(await search.isVisible()).toBe(false);
            await gateway.resolveDeferred(wizardNext, { done: true, status: "cancelled" });
          } else {
            await gateway.resolveDeferred(order === "verification first" ? activate : cancel);
          }
          await expect.poll(() => search.isVisible()).toBe(true);
          expect(await search.inputValue()).toBe("ollama");
          await expect
            .poll(() =>
              dialog
                .getByRole("button", { name: "Test & use: Ollama Cloud", exact: true })
                .isEnabled(),
            )
            .toBe(true);
          if (order !== "cancel timeout") {
            await gateway.resolveDeferred(order === "verification first" ? cancel : activate);
          }
          await gateway.resolveDeferred(detect);
          await dialog.locator(".model-provider-catalog__refresh:enabled").waitFor();
          expect(await search.inputValue()).toBe("ollama");
          expect(await dialog.locator("[data-models-key-dialog]").count()).toBe(0);
          await setup.expectRequestCounts(gateway, {
            [activate]: retry ? 2 : 1,
            [wizardNext]: order === "cancel timeout" ? 1 : 0,
            [cancel]: 1,
            "openclaw.setup.activate": 0,
            "models.authSetApiKey": 1,
          });
        },
      );
    },
  );

  it("lets a read-only operator search account capabilities without local discovery", async () => {
    await suite.withPage(
      { viewport: { width: 820, height: 900 }, reducedMotion: "reduce" },
      async ({ page }) => {
        const gateway = await installSetupGateway(page, {
          operatorScopes: ["operator.read"],
          featureMethods: [setup.setupRpc.detect, setup.setupRpc.activate, "models.authSetApiKey"],
          methodResponses: {
            "config.get": sourceConfigSnapshot(
              { agents: { defaults: { model: "example/existing" } } },
              "configured",
            ),
            "models.authStatus": {
              ts: 1,
              providers: [],
              providerCapabilities: ["openai", "anthropic"].map((id) =>
                capability(id, { quickApiKeySetup: true }),
              ),
            },
          },
        });
        await page.goto(suite.server.baseUrl + "settings/model-providers");
        const browse = page.getByRole("button", { name: "Browse providers", exact: true });
        await browse.click();
        const dialog = page.getByRole("dialog", { name: "Browse providers", exact: true });
        await dialog.getByRole("searchbox").fill("anthropic");
        await expect.poll(() => dialog.locator("[data-models-catalog-provider]").count()).toBe(1);
        const account = dialog.locator('[data-models-catalog-provider="account:anthropic"] button');
        await account.waitFor();
        expect(await account.isDisabled()).toBe(true);
        await writeFile(
          path.join(suite.artifactDir, "browse-only.png"),
          await page.screenshot({ animations: "disabled", caret: "hide" }),
        );
        await page.keyboard.press("Escape");
        await setup.expectFocused(browse);
        await setup.expectRequestCounts(gateway, {
          [setup.setupRpc.detect]: 0,
          [setup.setupRpc.activate]: 0,
          "models.authSetApiKey": 0,
          "models.authLogin": 0,
        });
      },
    );
  });

  it("shows pending detection, retryable failure and empty search without hiding account choices", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" },
      async ({ page }) => {
        const gateway = await installSetupGateway(page, {
          featureMethods: [setup.setupRpc.detect, setup.setupRpc.prepare],
          deferredMethods: [setup.setupRpc.detect],
          methodResponses: {
            "config.get": sourceConfigSnapshot(
              { agents: { defaults: { model: "example/existing" } } },
              "configured",
            ),
            "models.authStatus": {
              ts: 1,
              providers: [],
              providerCapabilities: [capability("openai", { quickApiKeySetup: true })],
            },
            [setup.setupRpc.detect]: setup.makeDetection({ setupComplete: true }),
          },
        });
        await page.goto(suite.server.baseUrl + "settings/model-providers");
        await page.getByRole("button", { name: "+ Add provider", exact: true }).click();
        await gateway.waitForRequest(setup.setupRpc.detect);
        const catalog = page.locator("[data-models-catalog]");
        await catalog.getByRole("searchbox").waitFor();
        const capture = async (name: string) => {
          const frame = await takeControlUiScreenshotFrame(
            page,
            catalog,
            [catalog.getByRole("searchbox")],
            { animations: "disabled" },
          );
          await writeFile(path.join(suite.artifactDir, name + ".png"), frame.png);
        };
        await capture("catalog-loading");
        const loadingVisible = await catalog.getByRole("status").isVisible();
        expect(
          await catalog.getByRole("button", { name: "Save API key: OpenAI", exact: true }).count(),
        ).toBe(1);
        await gateway.rejectDeferred(setup.setupRpc.detect, {
          code: "UNAVAILABLE",
          message: "Synthetic discovery service unavailable",
        });
        await catalog
          .getByRole("alert")
          .filter({ hasText: "Synthetic discovery service unavailable" })
          .waitFor();
        await capture("catalog-error");
        await gateway.deferNext(setup.setupRpc.detect);
        await catalog.getByRole("button", { name: "Retry: Local models", exact: true }).click();
        await gateway.waitForRequest(setup.setupRpc.detect, { after: 1 });
        const prerequisite = "stored credentials found; runtime installation required";
        await gateway.resolveDeferred(
          setup.setupRpc.detect,
          setup.makeDetection({
            setupComplete: true,
            candidates: [
              setup.candidate("codex-cli", "Codex", "openai/example", { detail: prerequisite }),
            ],
          }),
        );
        await expect.poll(() => catalog.getByRole("alert").count()).toBe(0);
        await catalog.getByRole("searchbox").fill("codex");
        const runtime = catalog.locator(
          '[data-models-catalog-provider="candidate:codex-cli:openai/example"]',
        );
        await runtime
          .getByRole("button", { name: "Test & use for this agent: openai/example" })
          .waitFor();
        await capture("catalog-runtime");
        expect(await runtime.getByText(prerequisite).isVisible()).toBe(true);
        expect(await runtime.getByText("Account ready", { exact: true }).isVisible()).toBe(true);
        expect(await gateway.getRequests(setup.setupRpc.activate)).toHaveLength(0);
        await catalog.getByRole("searchbox").fill("synthetic-no-match-9000");
        await catalog.getByText("No providers match your search.", { exact: true }).waitFor();
        await capture("catalog-empty");
        expect(loadingVisible).toBe(true);
        expect(await gateway.getRequests(setup.setupRpc.detect)).toHaveLength(2);
      },
    );
  });
  it("browses every eligible choice, intersects local search and returns from reviewed setup in one dialog", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" },
      async ({ page }) => {
        const gateway = await installSetupGateway(page, {
          deferredMethods: [setup.setupRpc.detect],
          featureMethods: [
            setup.setupRpc.detect,
            setup.setupRpc.prepare,
            setup.setupRpc.auth,
            setup.setupRpc.activate,
            setup.setupRpc.cancel,
            setup.setupRpc.next,
          ],
          methodResponses: {
            "models.authStatus": {
              ts: 1,
              providers: [],
              providerCapabilities: [
                ...providers.map((provider) =>
                  capability(provider, { featured: true, quickApiKeySetup: true }),
                ),
                capability("ollama-cloud", {
                  groupId: "ollama",
                  quickApiKeySetup: true,
                  quickApiKeyGroupLabel: "Ollama Cloud",
                }),
                ...["abliteration", "baseten", "byteplus", "cerebras"].map((provider) =>
                  capability(provider, { quickApiKeySetup: true }),
                ),
                ...Array.from({ length: 78 }, (_, index) =>
                  capability(`example-${index}`, { quickApiKeySetup: true }),
                ),
              ],
            },
            [setup.setupRpc.detect]: detection,
            [setup.setupRpc.prepare]: setup.runningWizard("prepare-session"),
            [setup.setupRpc.activate]: setup.runningWizard("manual-session"),
            [setup.setupRpc.next]: setup.runningStep(
              "review",
              "confirm",
              "Review local runtime installation",
              { initialValue: false },
            ),
            [setup.setupRpc.cancel]: { status: "cancelled" },
          },
        });
        await page.goto(suite.server.baseUrl + "settings/model-providers");
        const add = page.getByRole("button", { name: "+ Add provider", exact: true });
        await add.waitFor();
        for (const width of [1280, 400]) {
          await page.setViewportSize({ width, height: 900 });
          await add.scrollIntoViewIfNeeded();
          const refresh = page.locator(".model-providers__refresh-button");
          expect((await refresh.boundingBox())!.x).toBeLessThan((await add.boundingBox())!.x);
          const frame = await takeControlUiScreenshotFrame(page, page.locator(".shell"), [add], {
            animations: "disabled",
          });
          await writeFile(path.join(suite.artifactDir, `after-page-${width}.png`), frame.png);
        }
        await page.setViewportSize({ width: 1280, height: 900 });
        await add.click();
        const catalog = page.locator("[data-models-catalog]");
        await catalog.waitFor();
        await gateway.waitForRequest(setup.setupRpc.detect);
        const accounts = catalog.locator('[data-models-catalog-provider^="account:"] button');
        await expect.poll(() => accounts.count()).toBe(90);
        const accountPositions = () =>
          accounts.evaluateAll((buttons) =>
            buttons.map((button) => {
              const { x, y, width, height } = button.getBoundingClientRect();
              return [button.getAttribute("aria-label"), x, y, width, height];
            }),
          );
        const initialPositions = await accountPositions();
        await gateway.resolveDeferred(setup.setupRpc.detect, detection);
        await expect.poll(() => catalog.locator("[data-models-catalog-provider]").count()).toBe(99);
        expect(await accountPositions()).toEqual(initialPositions);
        expect(await page.getByRole("dialog").count()).toBe(1);
        expect(await catalog.locator(".model-provider-catalog__popular > article").count()).toBe(8);
        expect(
          await catalog
            .locator(".model-provider-catalog__popular > article")
            .evaluateAll((elements) =>
              elements.map((element) => element.getAttribute("data-models-catalog-provider")),
            ),
        ).toEqual([
          "account:openai",
          "account:anthropic",
          "account:google",
          "account:openrouter",
          "account:github-copilot",
          "account:xai",
          "account:deepseek",
          "account:abliteration",
        ]);
        expect(
          await catalog
            .locator(".model-provider-catalog__remaining > article")
            .last()
            .getAttribute("data-models-catalog-provider"),
        ).toBe("auth:custom-api-key");
        const allIds = await catalog
          .locator("[data-models-catalog-provider]")
          .evaluateAll((elements) =>
            elements.map((element) => element.getAttribute("data-models-catalog-provider")),
          );
        expect(new Set(allIds).size).toBe(allIds.length);
        const expectReadable = async (count: number) => {
          const copy = catalog.locator(
            "[data-models-catalog-provider] .model-provider-login__copy",
          );
          expect(await copy.count()).toBe(count);
          expect(
            await copy.evaluateAll((rows) =>
              rows.flatMap((row) =>
                [...row.querySelectorAll<HTMLElement>("h3, span")]
                  .filter(
                    (text) =>
                      !text.checkVisibility({ visibilityProperty: true }) ||
                      text.scrollWidth > text.clientWidth ||
                      text.scrollHeight > text.clientHeight,
                  )
                  .map((text) => text.textContent),
              ),
            ),
          ).toEqual([]);
          expect(
            await catalog.evaluate((element) => element.scrollWidth <= element.clientWidth),
          ).toBe(true);
        };
        for (const width of [1280, 820, 400]) {
          await page.setViewportSize({ width, height: 900 });
          const lastPopular = await catalog
            .locator(".model-provider-catalog__popular > article")
            .last()
            .boundingBox();
          const bounds = await page.getByRole("dialog").boundingBox();
          const cards = await catalog
            .locator(".model-provider-catalog__popular > article")
            .evaluateAll((elements) =>
              elements.slice(0, 2).map((element) => ({
                x: element.getBoundingClientRect().x,
                y: element.getBoundingClientRect().y,
                width: element.getBoundingClientRect().width,
              })),
            );
          expect(cards[0]!.y).toBe(cards[1]!.y);
          expect(cards[0]!.x).toBeLessThan(cards[1]!.x);
          expect(
            await catalog
              .locator(".plugin-card-title-row h3")
              .evaluateAll((elements) =>
                elements.every(
                  (element) =>
                    getComputedStyle(element).whiteSpace === "normal" &&
                    element.getAttribute("title") === element.textContent,
                ),
              ),
          ).toBe(true);
          await expectReadable(99);
          expect(lastPopular!.y + lastPopular!.height).toBeLessThan(bounds!.y + bounds!.height);
          const frame = await takeControlUiScreenshotFrame(
            page,
            catalog,
            [catalog.getByRole("searchbox")],
            { animations: "disabled" },
          );
          await writeFile(path.join(suite.artifactDir, `after-browse-${width}.png`), frame.png);
          const remaining = catalog.locator(".model-provider-catalog__remaining > article").first();
          await remaining.scrollIntoViewIfNeeded();
          const below = await takeControlUiScreenshotFrame(page, catalog, [remaining], {
            animations: "disabled",
          });
          await writeFile(path.join(suite.artifactDir, `after-remaining-${width}.png`), below.png);
          await catalog.getByRole("searchbox").scrollIntoViewIfNeeded();
        }
        const search = catalog.getByRole("searchbox");
        const before = await gateway.getRequests();
        await search.fill("llama");
        await expect.poll(() => catalog.locator("[data-models-catalog-provider]").count()).toBe(5);
        for (const width of [1280, 820, 400]) {
          await page.setViewportSize({ width, height: 900 });
          const frame = await takeControlUiScreenshotFrame(page, catalog, [search], {
            animations: "disabled",
          });
          await writeFile(path.join(suite.artifactDir, `after-search-${width}.png`), frame.png);
          await expectReadable(5);
        }
        await catalog.getByRole("tab", { name: "All providers", exact: true }).focus();
        await page.keyboard.press("ArrowRight");
        await expect
          .poll(() =>
            catalog
              .getByRole("tab", { name: "Local models", exact: true })
              .getAttribute("aria-selected"),
          )
          .toBe("true");
        expect(await catalog.locator("[data-models-catalog-provider]").count()).toBe(4);
        for (const width of [1280, 820, 400]) {
          await page.setViewportSize({ width, height: 900 });
          const frame = await takeControlUiScreenshotFrame(page, catalog, [search], {
            animations: "disabled",
          });
          await writeFile(path.join(suite.artifactDir, `after-local-${width}.png`), frame.png);
          await expectReadable(4);
        }
        await search.fill("");
        await expect.poll(() => catalog.locator("[data-models-catalog-provider]").count()).toBe(7);
        expect(
          await catalog.locator('[data-models-catalog-provider="account:ollama"]').count(),
        ).toBe(0);
        expect(await catalog.getByText("Hosted Example", { exact: true }).count()).toBe(0);
        expect((await gateway.getRequests(setup.setupRpc.detect)).length).toBe(1);
        expect((await gateway.getRequests(setup.setupRpc.prepare)).length).toBe(0);
        await search.fill("llama");
        const original = await page.getByRole("dialog").elementHandle();
        const catalogBounds = await page.getByRole("dialog").boundingBox();
        await catalog.locator('button[data-prepare-choice="llama-cpp"]').click();
        await page.getByText("Review local runtime installation", { exact: true }).waitFor();
        expect(await page.getByRole("dialog").count()).toBe(1);
        expect(await original!.evaluate((element) => element.isConnected)).toBe(true);
        expect(await page.getByRole("dialog").boundingBox()).toEqual(catalogBounds);
        expect((await gateway.waitForRequest(setup.setupRpc.prepare)).params).toMatchObject({
          agentId: "main",
          authChoice: "llama-cpp",
        });
        expect(
          (await gateway.getRequests(setup.setupRpc.next)).every(
            (request) =>
              !request.params || typeof request.params !== "object" || !("value" in request.params),
          ),
        ).toBe(true);
        await page
          .getByRole("navigation", { name: "Provider setup" })
          .getByRole("button", { name: "Add a provider", exact: true })
          .click();
        await search.waitFor();
        expect(await search.inputValue()).toBe("llama");
        expect(await page.getByRole("dialog").boundingBox()).toEqual(catalogBounds);
        expect(
          await catalog
            .getByRole("tab", { name: "Local models", exact: true })
            .getAttribute("aria-selected"),
        ).toBe("true");
        expect(await page.getByRole("dialog").count()).toBe(1);
        expect(before.length).toBeGreaterThan(0);
        await page.keyboard.press("Escape");
        await catalog.waitFor({ state: "hidden" });
        await add.click();
        await catalog.waitFor();
        await search.fill("anthropic");
        await catalog.locator('[data-models-catalog-provider="account:anthropic"] button').click();
        const key = page.locator('[data-models-key-dialog] input[type="password"]');
        await key.waitFor();
        expect(await page.getByRole("dialog").boundingBox()).toEqual(catalogBounds);
        await expect
          .poll(() => key.evaluate((element) => element === document.activeElement))
          .toBe(true);
        await page
          .getByRole("navigation", { name: "Provider setup" })
          .getByRole("button", { name: "Add a provider", exact: true })
          .click();
        await search.waitFor();
        expect(await search.inputValue()).toBe("anthropic");
        expect(await page.getByRole("dialog").count()).toBe(1);
        await search.fill("vllm");
        await catalog.locator('[data-models-catalog-provider="manual:local-key"] button').click();
        const manual = page.locator('.model-setup__manual input[type="password"]');
        await manual.fill("synthetic-manual-only");
        await page.locator(".model-setup__manual .btn.primary").click();
        await page.getByText("Review local runtime installation", { exact: true }).waitFor();
        await page
          .getByRole("navigation", { name: "Provider setup" })
          .getByRole("button", { name: "Add a provider", exact: true })
          .click();
        await search.waitFor();
        expect(await manual.count()).toBe(0);
        expect(await search.inputValue()).toBe("vllm");
        expect(await page.getByRole("dialog").boundingBox()).toEqual(catalogBounds);
      },
    );
  });
});
