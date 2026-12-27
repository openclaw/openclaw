import { expect, it } from "vitest";
import { sourceConfigSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import { installMockGateway, reconnectMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import * as setup from "./model-setup-fixtures.test-support.ts";
import { installSetupGateway, openModelSetup } from "./model-setup.test-support.ts";

const rpc = setup.setupRpc;
const suite = createControlUiE2eSuite({
  name: "Models discovery credential recovery",
  startServerBeforeBrowser: true,
});

suite.define(() => {
  it.each([
    { entry: "inline", preparedRef: true, target: "chat" },
    { entry: "inline", preparedRef: false, target: "chat" },
    { entry: "inline", preparedRef: false, target: "utility" },
    { entry: "inline", preparedRef: true, target: "utility" },
    { entry: "advanced", preparedRef: true, target: "chat" },
    { entry: "advanced", preparedRef: false, target: "chat" },
  ])(
    "keeps the $target selection contract after $entry preparation (prepared ref: $preparedRef)",
    async ({ entry, preparedRef, target }) => {
      await suite.withPage(
        setup.setupContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" }),
        async ({ page }) => {
          const current = "openai/gpt-5";
          const local = "ollama/example-local";
          const kind = "provider-auto:ollama";
          const role = target === "utility" ? { modelTarget: "utility" as const } : {};
          const icon = "https://example.test/provider.png";
          const initial = setup.makeDetection({
            setupComplete: true,
            authOptions: entry === "advanced" ? [{ ...setup.providerLogin, icon }] : [],
            configuredModel: current,
            prepareOptions: [{ id: "ollama", label: "Ollama", ...role }],
          });
          const gateway = await installSetupGateway(page, {
            agentModel: current,
            models: [{ id: "gpt-5", name: "GPT-5", provider: "openai", available: true }],
            featureMethods: [
              "openclaw.setup.options",
              rpc.detect,
              rpc.prepare,
              rpc.activate,
              rpc.next,
            ],
            deferredMethods: [rpc.prepare],
            methodResponses: {
              "config.get": sourceConfigSnapshot({ agents: { defaults: { model: current } } }),
              "openclaw.setup.options": initial,
              [rpc.detect]: initial,
              [rpc.activate]: {
                done: true,
                status: "done",
                modelActivation: { modelRef: local, ...role },
              },
            },
          });
          if (entry === "inline") {
            await page.goto(suite.server.baseUrl + "settings/model-providers");
            await page.locator('[data-models-catalog-provider="ollama"] button').click();
          } else {
            let iconReads = 0;
            await page.route(
              (url) => url.pathname.endsWith("/catalog-icon/" + encodeURIComponent(icon)),
              (route) => {
                iconReads++;
                return route.fulfill({ status: 404 });
              },
            );
            await page.goto(suite.server.baseUrl + "settings/model-setup");
            await page.locator('[data-models-catalog-provider="ollama"] button').waitFor();
            expect(iconReads).toBe(0);
            await openModelSetup(page);
            await expect.poll(() => iconReads).toBe(1);
            const prepare = page.locator('[data-prepare-choice="ollama"] button');
            await expect.poll(() => prepare.isEnabled()).toBe(true);
            const dialog = page.getByRole("dialog", { name: "Available models" });
            await dialog.getByRole("button", { name: "Close", exact: true }).click();
            await dialog.waitFor({ state: "hidden" });
            await page.locator('[data-models-catalog-provider="ollama"] button').waitFor();
            await openModelSetup(page);
            await expect.poll(() => prepare.isEnabled()).toBe(true);
            expect(await gateway.getRequests("models.list", { refresh: true })).toHaveLength(0);
            await setup.expectRequestCounts(gateway, {
              "config.patch": 0,
              "config.set": 0,
              "config.apply": 0,
              [rpc.activate]: 0,
              [rpc.prepare]: 0,
            });
            await prepare.click();
          }
          expect((await gateway.waitForRequest(rpc.prepare)).params).toMatchObject({
            agentId: "main",
            authChoice: "ollama",
          });
          const discovery = page.getByRole("dialog", { name: "Available models" });
          if (entry === "inline") {
            expect(await discovery.count()).toBe(0);
          }
          const otherDefault = entry === "inline" && preparedRef && target === "chat";
          await gateway.setMethodResponse(rpc.detect, {
            ...initial,
            candidates: [
              setup.candidate(kind, "Ollama", otherDefault ? "ollama/another-model" : local, {
                brandId: "ollama",
                ...role,
              }),
            ],
          });
          await gateway.resolveDeferred(rpc.prepare, {
            done: true,
            status: "done",
            ...(preparedRef ? { preparedModelRef: local } : {}),
          });
          if (target !== "utility" || !preparedRef) {
            const rows = discovery.locator(`[data-candidate-kind="${kind}"]`);
            const use = rows.filter({ hasText: local }).getByRole("button", {
              name: target === "utility" ? "Use as utility" : "Test & use for this agent",
            });
            await use.waitFor();
            await expect.poll(() => use.isEnabled()).toBe(true);
            expect(await rows.count()).toBe(otherDefault ? 2 : 1);
            expect(await gateway.getRequests(rpc.detect)).toHaveLength(entry === "inline" ? 1 : 2);
            expect(await gateway.getRequests("config.patch")).toHaveLength(0);
            expect(await gateway.getRequests(rpc.activate)).toHaveLength(0);

            await use.click();
          }
          expect((await gateway.waitForRequest(rpc.activate)).params).toMatchObject({
            agentId: "main",
            kind,
            modelRef: local,
            ...role,
          });
          await page
            .getByRole("heading", {
              name: target === "utility" ? "Setup & utility model ready" : "Model verified",
            })
            .waitFor();
          expect(await gateway.getRequests(rpc.activate)).toHaveLength(1);
          expect(await discovery.count()).toBe(0);
        },
      );
    },
  );

  it("keeps inline preparation dismissed when its scan finishes late", async () => {
    await suite.withPage(setup.setupContext(), async ({ page }) => {
      const options = "openclaw.setup.options";
      const initial = setup.makeDetection({ prepareOptions: setup.localPrepareOptions() });
      const gateway = await installSetupGateway(page, {
        featureMethods: [options, ...setup.localSetupFeatures],
        deferredMethods: [rpc.detect],
        methodResponses: {
          "config.get": sourceConfigSnapshot({ agents: { defaults: { model: "openai/gpt-5" } } }),
          [options]: initial,
          [rpc.prepare]: { done: true, status: "done" },
        },
      });
      await page.goto(suite.server.baseUrl + "settings/model-providers");
      const card = page.locator('[data-models-catalog-provider="lmstudio"]');
      await card.getByRole("button").click();
      await gateway.waitForRequest(rpc.detect);
      await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      await gateway.resolveDeferred(rpc.detect, {
        ...initial,
        candidates: [setup.candidate("provider-auto:lmstudio", "LM Studio", "lmstudio/example")],
      });
      await card.getByText("Detected", { exact: true }).waitFor();
      expect(await page.getByRole("dialog").count()).toBe(0);
      expect(await gateway.getRequests(rpc.activate)).toHaveLength(0);
    });
  });

  it("reports an inline setup load failure once without starting detection", async () => {
    await suite.withPage({ viewport: { width: 390, height: 844 } }, async ({ page }) => {
      const module = controlUiE2eBuiltModuleRequest(
        "ui/src/pages/model-setup/model-setup-page.tsx",
      );
      await page.route(module, (route) => route.abort("failed"));
      const gateway = await installMockGateway(page, { featureMethods: [rpc.detect] });
      await page.goto(suite.server.baseUrl + "settings/model-providers?connect=1");
      const error = page.getByRole("alert").filter({ hasText: "Local model setup could not load" });
      await error.waitFor();
      expect(await error.count()).toBe(1);
      expect(await page.getByRole("dialog", { name: "Available models" }).count()).toBe(0);
      expect(await gateway.getRequests(rpc.detect)).toHaveLength(0);
    });
  });

  it.each([false, true])(
    "shows missing setup options without scanning until Refresh (advertised: %s)",
    async (advertised) => {
      await suite.withPage(setup.setupContext(), async ({ page }) => {
        const options = "openclaw.setup.options";
        const gateway = await installSetupGateway(page, {
          featureMethods: [rpc.detect, rpc.prepare, ...(advertised ? [options] : [])],
          methodResponses: {
            "config.get": sourceConfigSnapshot({ agents: { defaults: { model: "openai/gpt-5" } } }),
            [options]: {
              __mockError: { code: "UNAVAILABLE", message: "Setup options unavailable" },
            },
            [rpc.detect]: setup.makeDetection({ prepareOptions: setup.localPrepareOptions() }),
          },
        });
        await page.goto(suite.server.baseUrl + "settings/model-providers");
        const error = page.getByRole("alert").filter({ hasText: "Setup options unavailable" });
        await error.waitFor();
        expect((await gateway.waitForRequest(options)).params).toEqual({ agentId: "main" });
        expect(await gateway.getRequests(rpc.detect)).toHaveLength(0);
        await page.getByRole("button", { name: "Refresh local models", exact: true }).click();
        await page.locator('[data-models-catalog-provider="lmstudio"]').waitFor();
        await error.waitFor({ state: "hidden" });
        expect(await gateway.getRequests(rpc.detect)).toHaveLength(1);
        expect(await gateway.getRequests(options)).toHaveLength(1);
      });
    },
  );

  it("discovers both catalogs without advertised options on a fresh install and searches without activating", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const detection = setup.makeDetection({
        setupComplete: true,
        candidates: [
          setup.candidate("provider-auto:local-extra", "Local Extra", "local-extra/demo", {
            detail: "Available locally",
          }),
        ],
        prepareOptions: [
          { id: "local-extra", label: "Local Extra", actionLabel: "Connect server" },
        ],
      });
      const gateway = await installSetupGateway(page, {
        featureMethods: [rpc.detect, rpc.prepare, rpc.next],
        methodResponses: {
          "config.get": sourceConfigSnapshot({}),
          "openclaw.setup.options": setup.makeDetection({
            prepareOptions: detection.prepareOptions,
          }),
          [rpc.detect]: detection,
          [rpc.prepare]: setup.runningWizard(),
          [rpc.next]: setup.runningStep("server", "text", "Server address"),
          "models.authStatus": {
            ts: 1,
            providers: [],
            providerCapabilities: [
              { provider: "openai", quickApiKeySetup: true, featured: true },
              { provider: "openrouter", quickApiKeySetup: true },
            ],
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}settings/model-providers?connect=1`);
      const localGroup = page.getByRole("button", { name: /^local models\b/iu });
      const remoteGroup = page.getByRole("button", { name: /^remote providers\b/iu });
      const search = page.getByRole("searchbox", { name: "Search providers…", exact: true });
      const localCard = page.locator('[data-models-catalog-provider="local-extra"]');
      const remoteCard = page.locator('[data-models-catalog-provider="openrouter"]');
      await localCard.getByText("Detected", { exact: true }).waitFor();
      expect((await gateway.waitForRequest("openclaw.setup.options")).params).toEqual({
        agentId: "main",
      });
      expect(await gateway.getRequests(rpc.detect)).toHaveLength(1);
      expect(await page.locator("[data-models-catalog]").getByRole("tab").count()).toBe(0);
      expect(await remoteCard.isVisible()).toBe(false);
      expect(await search.getAttribute("placeholder")).toBe("Search providers…");
      await expect
        .poll(() => search.evaluate((input) => input === document.activeElement))
        .toBe(true);
      await search.fill("openrouter");
      await remoteCard.waitFor();
      await search.clear();
      await localGroup.click();
      expect(await localCard.isVisible()).toBe(false);
      await remoteGroup.click();
      await search.fill("local extra");
      await localCard.waitFor();
      await remoteGroup.waitFor({ state: "hidden" });
      expect(await remoteCard.isVisible()).toBe(false);
      await localGroup.click();
      await expect.poll(() => localGroup.getAttribute("aria-expanded")).toBe("false");
      expect(await localCard.isVisible()).toBe(false);
      await search.fill("extra");
      await localCard.waitFor();
      expect(await localGroup.getAttribute("aria-expanded")).toBe("true");
      await search.fill("openrouter");
      await remoteCard.waitFor();
      await localGroup.waitFor({ state: "hidden" });
      await remoteGroup.click();
      await expect.poll(() => remoteGroup.getAttribute("aria-expanded")).toBe("false");
      expect(await remoteCard.isVisible()).toBe(false);
      await remoteGroup.click();
      await remoteCard.waitFor();
      expect(await remoteGroup.getAttribute("aria-expanded")).toBe("true");
      await search.clear();
      await expect.poll(() => remoteGroup.isVisible()).toBe(true);
      await expect.poll(() => localGroup.isVisible()).toBe(true);
      await expect.poll(() => remoteGroup.getAttribute("aria-expanded")).toBe("false");
      await expect.poll(() => localGroup.getAttribute("aria-expanded")).toBe("false");
      expect(await localCard.isVisible()).toBe(false);
      const previousScans = (await gateway.getRequests(rpc.detect)).length;
      await page.getByRole("button", { name: "Refresh local models", exact: true }).click();
      await gateway.waitForRequest(rpc.detect, { after: previousScans });
      await expect.poll(() => localGroup.getAttribute("aria-expanded")).toBe("false");
      expect(await gateway.getRequests(rpc.prepare)).toHaveLength(0);
      await localGroup.click();
      await localCard.getByRole("button").click();
      expect((await gateway.waitForRequest(rpc.prepare)).params).toMatchObject({
        authChoice: "local-extra",
      });
    });
  });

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
        await page.goto(suite.server.baseUrl + "settings/model-providers?connect=1");
        await page.locator("[data-models-login-discover]").click();
        const choice = kind === "auth" ? "setup-only" : "ollama";
        await page.locator(`[data-${kind}-choice="${choice}"] button`).click();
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
