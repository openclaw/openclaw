import assert from "node:assert/strict";
import path from "node:path";
import { expect, it } from "vitest";
import { resolveModelProviderCapabilities } from "../../../src/gateway/server-methods/model-provider-capabilities.ts";
import { loadPluginManifest } from "../../../src/plugins/manifest.ts";
import { createPluginMetadataSnapshotFixture } from "../../../src/plugins/plugin-metadata.test-support.ts";
import type { ProviderLoginOption } from "../api/types.ts";
import { sourceConfigSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { capability, loginOption } from "../test-helpers/model-providers.ts";
import {
  openChatModelPicker,
  pickerValue as modelPickerValue,
} from "../test-helpers/select-picker-e2e.ts";
import { sessionsUsageResponse } from "../test-helpers/sessions-usage-response.ts";
import { agentRoster } from "./agent-roster.test-support.ts";
import { createSettingsPageOptions } from "./config-composer-fixtures.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import { createProviderProofCapture, expandProvider } from "./model-providers.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI model provider login mocked Gateway E2E",
  startServerBeforeBrowser: true,
});
const recordVisuals = process.env.OPENCLAW_UI_E2E_RECORD === "1";

const captureProviderProof = recordVisuals
  ? createProviderProofCapture(() => suite.artifactDir)
  : () => {};

function exampleSignInMethods(...loginOptions: ProviderLoginOption[]) {
  return [capability("example", { loginOptions })];
}

function openaiSettingsCapabilities() {
  const rootDir = path.resolve("extensions/openai");
  const loaded = loadPluginManifest(rootDir, false);
  if (!loaded.ok) {
    throw new Error(loaded.error);
  }
  const { id, providers, providerAuthChoices } = loaded.manifest;
  return resolveModelProviderCapabilities({
    config: {},
    workspaceDir: suite.artifactDir,
    metadataSnapshot: createPluginMetadataSnapshotFixture({
      plugins: [{ id, rootDir, providers, providerAuthChoices, origin: "bundled" }],
    }),
  }).capabilities;
}

suite.define(() => {
  it("describes first-run sign-in without requiring an API key", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, colorScheme: "light", reducedMotion: "reduce" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "models.authLogin",
            "wizard.next",
            "openclaw.setup.detect",
          ],
          methodResponses: {
            "models.list": { models: [] },
            "openclaw.setup.detect": {
              candidates: [],
              manualProviders: [],
              setupComplete: false,
              workspace: "/workspace",
            },
            "models.authStatus": {
              ts: 1,
              providers: [],
              providerCapabilities: exampleSignInMethods(
                loginOption("example-browser", "example", "Sign in with browser", "oauth", {
                  groupLabel: "Example Cloud",
                  featured: true,
                }),
                loginOption(
                  "example-device",
                  "example",
                  "Sign in with a device code",
                  "device-code",
                  { groupLabel: "Example Cloud" },
                ),
              ),
            },
            "models.authLogin": { sessionId: "example-sign-in", done: false, status: "running" },
            "wizard.next": {
              done: false,
              status: "running",
              step: {
                id: "continue",
                type: "text",
                executor: "client",
                message: "Enter the verification code.",
              },
            },
          },
        });
        await page.goto(suite.server.baseUrl + "settings/model-providers");
        await page.locator('[data-models-catalog-provider="example"] button').click();
        const dialog = page.locator(".model-provider-login");
        await dialog.getByRole("heading", { name: "Example Cloud" }).waitFor();
        await captureProviderProof("sign-in-only-setup.png", dialog);
        expect(await dialog.locator(".oc-dialog__description").textContent()).not.toContain(
          "API key",
        );
        expect(await dialog.locator("[data-models-login-api-key]").count()).toBe(0);
        await dialog.getByRole("button", { name: "Sign in with browser", exact: true }).click();
        expect((await gateway.waitForRequest("models.authLogin")).params).toMatchObject({
          authChoice: "example-browser",
          selectModel: true,
        });
      },
    );
  });

  it("anchors text sign-in actions while retaining the stable dialog height", async () => {
    await suite.withPage(
      { viewport: { width: 1400, height: 900 }, reducedMotion: "reduce" },
      async ({ page }) => {
        const step = {
          id: "code",
          type: "text",
          executor: "client",
          message: "Enter the verification code.",
          placeholder: "Verification code",
        };
        const gateway = await installMockGateway(page, {
          featureMethods: [...defaultControlUiFeatureMethods, "models.authLogin", "wizard.next"],
          methodResponses: {
            "models.authStatus": {
              ts: 1,
              providers: [],
              providerCapabilities: exampleSignInMethods(
                loginOption("example-code", "example", "Example code sign-in", "oauth", {
                  featured: true,
                }),
              ),
            },
            "models.authLogin": { done: false, status: "running" },
            "wizard.next": {
              sequence: [
                { done: false, status: "running", step },
                {
                  done: false,
                  status: "running",
                  error: "Try the code again.",
                  step: { ...step, message: "Verification instructions. ".repeat(100) },
                },
                { done: true, status: "done" },
              ],
            },
          },
        });
        await page.goto(suite.server.baseUrl + "settings/model-providers?connect=1");
        await page.locator('[data-models-catalog-provider="example"] button').click();
        const wizard = page.locator(".model-setup-wizard");
        const input = wizard.getByPlaceholder("Verification code");
        const submit = wizard.getByRole("button", { name: "Submit", exact: true });
        await input.waitFor();
        for (const viewport of [
          { width: 1400, height: 900 },
          { width: 390, height: 844 },
        ]) {
          await page.setViewportSize(viewport);
          await expect
            .poll(() =>
              wizard.evaluate((panel) => {
                const box = panel.getBoundingClientRect();
                const form = panel.querySelector("form")!;
                const label = form.querySelector("label")!;
                const textStart = document.createRange();
                textStart.setStart(label.firstChild!, 0);
                textStart.setEnd(label.firstChild!, 1);
                const inputBounds = form.querySelector("input")!.getBoundingClientRect();
                const action = form
                  .querySelector<HTMLButtonElement>('button[type="submit"]')!
                  .getBoundingClientRect();
                return {
                  height: Math.round(box.height),
                  labelOffset: Math.round(
                    textStart.getBoundingClientRect().left - inputBounds.left,
                  ),
                  bottom: Math.round(box.bottom - action.bottom),
                  trailing: Math.round(box.right - action.right),
                };
              }),
            )
            .toEqual({ height: 420, labelOffset: 0, bottom: 20, trailing: 20 });
        }
        await input.fill("first-code");
        await submit.click();
        await wizard.getByText("Try the code again.", { exact: true }).waitFor();
        await page.setViewportSize({ width: 390, height: 360 });
        await input.scrollIntoViewIfNeeded();
        await submit.scrollIntoViewIfNeeded();
        const point = await submit.evaluate((button) => {
          const box = button.getBoundingClientRect();
          return (
            document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === button
          );
        });
        expect(point).toBe(true);
        await input.fill("replacement-code");
        await gateway.setMethodResponse("models.authStatus", {
          ts: 2,
          providers: [
            {
              provider: "example",
              status: "ok",
              profiles: [{ profileId: "example:verified", type: "oauth", status: "ok" }],
            },
          ],
        });
        await submit.click();
        await page.getByRole("status").filter({ hasText: "Provider credentials saved." }).waitFor();
        expect((await gateway.getRequests("wizard.next")).at(-1)?.params).toMatchObject({
          answer: { value: "replacement-code" },
        });
      },
    );
  });

  it.each(["chat", "new"])(
    "opens existing provider settings from %s without starting a connection",
    async (origin) => {
      await suite.withPage(
        { ...createControlUiE2eContextOptions(), reducedMotion: "reduce" },
        async ({ page }) => {
          const gateway = await installMockGateway(page, {
            assistantAgentId: "main",
            defaultAgentId: "main",
            sessionKey: "agent:writer:main",
            models: [
              { id: "gpt-5.5", name: "GPT-5.5", provider: "openai", available: true },
              {
                id: "claude-sonnet-4-6",
                name: "Claude Sonnet 4.6",
                provider: "anthropic",
                available: true,
              },
            ],
            methodResponses: {
              "agents.list": agentRoster({ main: "Main", writer: "Writer" }, "main", "per-sender"),
              "models.authStatus": {
                ts: 1,
                providers: [
                  {
                    provider: "openai",
                    displayName: "OpenAI",
                    status: "ok",
                    profiles: [
                      {
                        profileId: "openai:saved",
                        type: "oauth",
                        status: "ok",
                        source: "saved",
                        email: "alex@example.invalid",
                        displayName: "Sign in with ChatGPT",
                      },
                    ],
                  },
                  { provider: "anthropic", status: "ok", profiles: [] },
                ],
                providerCapabilities: [
                  { provider: "openai", apiKeySupported: true, quickApiKeySetup: true },
                  { provider: "anthropic", apiKeySupported: true, quickApiKeySetup: true },
                ],
              },
            },
          });
          const query = origin === "chat" ? "session=agent:writer:main" : "agent=writer";
          await page.goto(`${suite.server.baseUrl}${origin}?${query}`);
          await openChatModelPicker(page);
          await page
            .locator('[data-chat-model-provider="openai"] [data-chat-model-provider-settings]')
            .click();
          await page.waitForURL("**/settings/model-providers*");
          const search = new URL(page.url()).searchParams;
          expect(search.get("provider")).toBe("openai");
          expect(search.has("connect")).toBe(false);
          await gateway.waitForRequest("models.authStatus", { match: { agentId: "writer" } });
          const card = await expandProvider(page, "openai");
          await card.getByText("alex@example.invalid", { exact: true }).waitFor();
          expect(await page.locator('[data-provider-id="anthropic"]').count()).toBe(0);
          expect(await page.locator("openclaw-modal-dialog").count()).toBe(0);
          await captureProviderProof(`provider-settings-${origin}.png`, card);
          await page.locator('[data-models-catalog-provider="openai"] button').click();
          const dialog = page.locator("openclaw-modal-dialog");
          await dialog.getByRole("heading", { name: "Add an account", exact: true }).waitFor();
          expect(await gateway.getRequests("models.authLogin")).toHaveLength(0);
        },
      );
    },
  );

  it("keeps browser sign-in available while an OAuth callback is pending", async () => {
    await suite.withPage(
      {
        colorScheme: "dark",
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { height: 1000, width: 1440 },
        ...(recordVisuals
          ? { recordVideo: { dir: suite.artifactDir, size: { height: 1000, width: 1440 } } }
          : {}),
      },
      async ({ page, context }) => {
        // Embedded browsers can refuse automatic windows; the explicit link must still work.
        await page.addInitScript(() => {
          window.open = () => null;
        });
        await context.route("https://provider.example/sign-in", (route) =>
          route.fulfill({ contentType: "text/html", body: "<h1>Example sign-in</h1>" }),
        );
        const providerCapabilities = exampleSignInMethods(
          loginOption("example-browser", "example", "Example browser sign-in", "oauth", {
            featured: true,
          }),
        );
        const gateway = await installMockGateway(page, {
          featureMethods: [...defaultControlUiFeatureMethods, "models.authLogin", "wizard.next"],
          heldMethods: ["wizard.next"],
          methodResponses: {
            // An agent with a model: this sign-in only adds the account.
            "config.get": sourceConfigSnapshot(
              { agents: { defaults: { model: "example/existing" } } },
              "models-login-callback",
            ),
            "models.authStatus": { ts: 1, providers: [], providerCapabilities },
            "models.authLogin": { done: false, status: "running" },
          },
        });
        await page.goto(`${suite.server.baseUrl}settings/model-providers`);
        await page.locator('[data-models-catalog-provider="example"] button').click();
        const login = await gateway.waitForRequest("models.authLogin");
        const loginParams = login.params;
        assert(loginParams && typeof loginParams === "object" && "sessionId" in loginParams);
        await gateway.waitForRequest("wizard.next");
        await gateway.deferNext("wizard.next", { answer: { stepId: "browser-note" } });
        await gateway.resolveDeferred("wizard.next", {
          done: false,
          status: "running",
          step: {
            id: "browser-note",
            type: "note",
            executor: "client",
            title: "Sign in to Example",
            message: "Finish signing in in your browser.",
            externalUrl: "https://provider.example/sign-in",
          },
        });
        await expect.poll(async () => (await gateway.getRequests("wizard.next")).length).toBe(2);
        expect((await gateway.getRequests("wizard.next")).at(-1)?.params).toEqual({
          sessionId: loginParams.sessionId,
          answer: { stepId: "browser-note" },
        });
        const dialog = page.locator("openclaw-modal-dialog");
        await captureProviderProof("login-browser-callback-pending.png", dialog);
        const openSignIn = dialog.getByRole("link", { name: "Reopen browser tab", exact: true });
        await openSignIn.waitFor();
        expect(await openSignIn.getAttribute("href")).toBe("https://provider.example/sign-in");
        expect(
          await dialog.getByRole("button", { name: "Copy sign-in link", exact: true }).isEnabled(),
        ).toBe(true);
        expect(
          await dialog.getByRole("button", { name: "Cancel sign-in", exact: true }).isEnabled(),
        ).toBe(true);
        await dialog.getByRole("status").filter({ hasText: "Waiting for" }).waitFor();
        expect(await dialog.getByRole("button", { name: "Continue", exact: true }).count()).toBe(0);
        expect(await dialog.locator('input[name="wizard-text"]').count()).toBe(0);
        const [signInPage] = await Promise.all([context.waitForEvent("page"), openSignIn.click()]);
        await signInPage.getByRole("heading", { name: "Example sign-in" }).waitFor();
        await signInPage.close();
        expect(await gateway.getRequests("models.authLogin")).toHaveLength(1);
        expect(await gateway.getRequests("wizard.next")).toHaveLength(2);
        await gateway.setMethodResponse("models.authStatus", {
          ts: 2,
          providerCapabilities,
          providers: [
            {
              provider: "example",
              displayName: "Example",
              status: "ok",
              profiles: [{ profileId: "example:new", type: "oauth", status: "ok" }],
            },
          ],
        });
        await gateway.resolveDeferred("wizard.next", { done: true, status: "done" });
        const saved = page.getByRole("status").filter({ hasText: "Provider credentials saved." });
        await saved.waitFor();
        await captureProviderProof("login-browser-callback-completed.png", dialog);
        await dialog.getByRole("button", { name: "Close", exact: true }).click();
        await dialog.waitFor({ state: "detached" });
        await page.locator('[data-provider-id="example"]').waitFor();
      },
    );
  });
  it("keeps the default after the native permission step", async () => {
    await suite.withPage(createSettingsPageOptions(), async ({ page }) => {
      const now = Date.now();
      const config = { agents: { defaults: { model: "example/existing" } } };
      const providerCapabilities = exampleSignInMethods(
        loginOption("example-device", "example", "Example device sign-in", "device-code", {
          featured: true,
          requiresSetup: true,
        }),
      );
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "models.authLogin", "wizard.next"],
        models: [{ id: "existing", name: "Existing model", provider: "example", available: true }],
        methodResponses: {
          "config.get": sourceConfigSnapshot(config, "models-login"),
          "models.authStatus": { ts: now, providers: [], providerCapabilities },
          "models.authLogin": { done: false, status: "running" },
          "wizard.next": {
            done: false,
            status: "running",
            step: {
              id: "device",
              type: "action",
              title: "Sign in to Example",
              message: "Enter this code on the sign-in page, then continue.",
              externalUrl: "https://example.invalid/device",
              deviceCode: { code: "TEST-1234" },
            },
          },
          "usage.status": { updatedAt: now, providers: [] },
          "sessions.usage": sessionsUsageResponse(),
        },
      });
      await page.goto(`${suite.server.baseUrl}settings/model-providers`);
      const primary = page.locator(".model-providers__defaults openclaw-select-picker").first();
      await expect.poll(() => modelPickerValue(primary)).toBe("example/existing");
      await captureProviderProof("login-models-before-native.png", primary);
      await page.locator('[data-models-catalog-provider="example"] button').click();
      const login = await gateway.waitForRequest("models.authLogin");
      const loginParams = login.params;
      assert(loginParams && typeof loginParams === "object" && "sessionId" in loginParams);
      expect(loginParams).toEqual({
        sessionId: expect.any(String),
        authChoice: "example-device",
        agentId: "main",
      });
      const dialog = page.locator("openclaw-modal-dialog");
      await dialog.getByText("TEST-1234", { exact: true }).waitFor();
      expect(
        await dialog
          .getByRole("link", { name: "Reopen browser tab", exact: true })
          .getAttribute("href"),
      ).toBe("https://example.invalid/device");
      await captureProviderProof("login-device-code-native.png", dialog.getByText("TEST-1234"));
      const authReads = (await gateway.getRequests("models.authStatus")).length;
      await gateway.setMethodResponse("models.authStatus", {
        ts: now,
        providerCapabilities,
        providers: [
          {
            provider: "example",
            displayName: "Example",
            status: "ok",
            profiles: [
              {
                profileId: "example:new",
                email: "signed-in@example.invalid",
                type: "oauth",
                status: "ok",
              },
            ],
          },
        ],
      });
      await gateway.setMethodResponse("wizard.next", {
        done: false,
        status: "running",
        step: {
          id: "native-permissions",
          type: "select",
          message: "Use Example Code’s native permissions?",
          initialValue: "all",
          options: [{ value: "all", label: "Continue" }],
        },
      });
      await dialog.getByRole("button", { name: "Continue", exact: true }).click();
      await dialog.getByText("Use Example Code’s native permissions?", { exact: true }).waitFor();
      const confirm = dialog.getByRole("button", { name: "Continue", exact: true });
      await confirm.waitFor();
      expect(await confirm.isEnabled()).toBe(true);
      expect((await gateway.getRequests("wizard.next")).at(-1)?.params).toEqual({
        sessionId: loginParams.sessionId,
        answer: { stepId: "device" },
      });
      await captureProviderProof("login-native-permissions.png", dialog);
      await gateway.setMethodResponse("wizard.next", {
        done: true,
        status: "done",
        modelActivation: { modelRef: "example/native" },
      });
      await confirm.click();
      await expect
        .poll(async () => {
          const requests = await gateway.getRequests("wizard.next");
          return requests.at(-1)?.params;
        })
        .toEqual({
          sessionId: loginParams.sessionId,
          answer: { stepId: "native-permissions", value: "all" },
        });
      const saved = page.getByRole("status").filter({
        hasText: "Provider enabled. The active model has not changed.",
      });
      await saved.waitFor();
      await captureProviderProof("login-after-saved-native.png", dialog);
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      const example = await expandProvider(page, "example");
      await example.getByText("signed-in@example.invalid", { exact: true }).waitFor();
      await expect
        .poll(async () => (await gateway.getRequests("models.authStatus")).length)
        .toBeGreaterThan(authReads);
      await expect.poll(() => modelPickerValue(primary)).toBe("example/existing");
      expect(new URL(page.url()).pathname).toBe("/settings/model-providers");
      expect(await gateway.getRequests("config.patch")).toHaveLength(0);
      expect(await gateway.getRequests("openclaw.setup.activate.start")).toHaveLength(0);
    });
  });
  it.each(["remote page", "remote Gateway"] as const)(
    "leads with Codex device sign-in on a phone: %s",
    async (connection) => {
      await suite.withPage(
        { viewport: { width: 390, height: 844 }, reducedMotion: "reduce", serviceWorkers: "block" },
        async ({ page, context }) => {
          const remote = "https://gateway.example.test";
          await context.route(remote + "/**", async (route) => {
            const url = new URL(route.request().url());
            await route.fulfill({
              response: await route.fetch({
                url: new URL(url.pathname + url.search, suite.server.baseUrl).href,
              }),
            });
          });
          const verificationUrl = "https://auth.openai.com/codex/device";
          await context.route(verificationUrl, (route) =>
            route.fulfill({ contentType: "text/html", body: "Enter your fixture code" }),
          );
          const gateway = await installMockGateway(page, {
            featureMethods: [...defaultControlUiFeatureMethods, "models.authLogin", "wizard.next"],
            methodResponses: {
              "models.authStatus": {
                ts: 1,
                providers: [],
                providerCapabilities: openaiSettingsCapabilities(),
              },
              "models.authLogin": { done: false, status: "running" },
              "wizard.next": {
                done: false,
                status: "running",
                step: {
                  id: "code",
                  type: "progress",
                  executor: "gateway",
                  externalUrl: verificationUrl,
                  deviceCode: { code: "TEST-1234" },
                },
              },
            },
          });
          const forwarded = connection === "remote Gateway";
          // A loopback Settings page can still control a remote Gateway. Only the test socket is used.
          if (forwarded) {
            await page.addInitScript(() => {
              window["__OPENCLAW_NATIVE_CONTROL_AUTH__"] = {
                gatewayUrl: "wss://gateway.example.test",
                token: null,
              };
            });
          }
          await page.goto(
            new URL("settings/model-providers", forwarded ? suite.server.baseUrl : remote).href,
          );
          await page.locator('[data-models-catalog-provider="openai"] button').click();
          const methods = page.locator("[data-models-login-choice]");
          await methods.waitFor();
          if (!forwarded) {
            await captureProviderProof("remote-login-choices.png", methods);
          }
          const dialog = page.getByRole("dialog");
          const primary = methods.getByRole("button").first();
          expect(await primary.locator("strong").textContent()).toBe(
            "Sign in to Codex with a code",
          );
          expect(await primary.locator("small").textContent()).toBe("ChatGPT subscription");
          expect(await dialog.getByRole("button", { name: /Sign in with ChatGPT/ }).count()).toBe(
            0,
          );
          expect(await dialog.getByRole("button", { name: /API key/ }).isVisible()).toBe(true);
          await expect
            .poll(() => primary.evaluate((button) => button === document.activeElement))
            .toBe(true);
          expect(await gateway.getRequests("models.authLogin")).toHaveLength(0);
          await gateway.deferNext("wizard.next");
          if (forwarded) {
            await dialog
              .getByText("Browser sign-in for the Responses API", { exact: true })
              .click();
            const browser = dialog.getByRole("button", { name: /Sign in with ChatGPT/ });
            expect(await browser.textContent()).toMatch(
              /Gateway computer.*forward its callback port/,
            );
            const reservedTab = page.waitForEvent("popup");
            await browser.click();
            const tabClosed = (await reservedTab).waitForEvent("close");
            expect((await gateway.waitForRequest("models.authLogin")).params).toMatchObject({
              authChoice: "openai/openai-token-sharing",
            });
            await gateway.waitForRequest("wizard.next");
            await gateway.resolveDeferred("wizard.next", { done: true, status: "cancelled" });
            await tabClosed;
            return;
          }
          const popup = page.waitForEvent("popup");
          await page.keyboard.press("Enter");
          expect((await gateway.waitForRequest("models.authLogin")).params).toMatchObject({
            authChoice: "openai/openai",
          });
          await gateway.waitForRequest("wizard.next");
          await gateway.deferNext("wizard.next");
          await gateway.resolveDeferred("wizard.next");
          await page.getByText("TEST-1234", { exact: true }).waitFor();
          await expect.poll(() => popup.then((tab) => tab.url())).toBe(verificationUrl);
          await gateway.waitForRequest("wizard.next", { after: 1 });
          await gateway.resolveDeferred("wizard.next", { done: true, status: "cancelled" });
        },
      );
    },
  );

  it("shows a provider's accounts and every connection method before browser sign-in", async () => {
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), reducedMotion: "reduce" },
      async ({ page, context }) => {
        const now = Date.now();
        const signInUrl = "https://provider.example/sign-in";
        await context.route("https://provider.example/**", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: "<title>Provider sign-in</title>Provider sign-in",
          }),
        );
        const gateway = await installMockGateway(page, {
          featureMethods: [
            "config.get",
            "config.patch",
            "models.authStatus",
            "models.authSetApiKey",
            "models.authLogin",
            "wizard.next",
            "wizard.cancel",
          ],
          methodResponses: {
            // The agent already has a model, so adding an account only saves it.
            "config.get": sourceConfigSnapshot(
              { agents: { defaults: { model: "openai/gpt-5.5" } } },
              "models-login-accounts",
            ),
            "models.authStatus": {
              ts: now,
              providers: [
                {
                  provider: "openai",
                  displayName: "OpenAI",
                  status: "ok",
                  profiles: [
                    {
                      profileId: "openai:codex",
                      type: "oauth",
                      status: "ok",
                      source: "external",
                      email: "alex@example.invalid",
                      displayName: "Codex CLI",
                    },
                    {
                      profileId: "openai:siwc",
                      type: "oauth",
                      status: "expiring",
                      expiry: { at: now + 3_600_000, remainingMs: 3_600_000, label: "1h" },
                      source: "saved",
                      email: "alex@example.invalid",
                      displayName: "Sign in with ChatGPT",
                    },
                  ],
                },
              ],
              providerCapabilities: openaiSettingsCapabilities(),
            },
            "models.authLogin": { done: false, status: "running" },
            "wizard.next": {
              sequence: [
                {
                  done: false,
                  status: "running",
                  step: {
                    id: "instructions",
                    type: "note",
                    executor: "client",
                    message: "Remote environment",
                    externalUrl: signInUrl,
                  },
                },
                {
                  done: false,
                  status: "running",
                  step: {
                    id: "browser",
                    type: "progress",
                    executor: "gateway",
                    externalUrl: signInUrl,
                    message: "Complete sign-in",
                  },
                },
                { done: true, status: "done" },
              ],
            },
          },
        });
        await page.goto(suite.server.baseUrl + "settings/model-providers");
        await page.locator('[data-models-catalog-provider="openai"] button').click();
        const dialog = page.locator(".model-setup-wizard");
        await dialog.getByText("Accounts available to this agent", { exact: true }).waitFor();
        const profiles = dialog.locator("[data-profile-id]");
        expect(await profiles.count()).toBe(2);
        expect(await profiles.first().textContent()).toContain("alex@example.invalid");
        expect(await profiles.first().textContent()).toContain("Codex CLI");
        expect(await profiles.last().textContent()).toContain("alex@example.invalid");
        expect(await profiles.last().textContent()).toContain("Access token expires in 1h");
        expect(await profiles.last().textContent()).toContain("Account added");
        expect(await profiles.last().textContent()).toContain(
          "Access-token expiry alone does not mean you need to sign in again.",
        );
        const connectionMethod = (label: string) =>
          dialog.getByRole("button").filter({
            has: page.locator("strong").filter({ hasText: label }),
          });
        expect(await dialog.locator("[data-models-login-choice] strong").allTextContents()).toEqual(
          ["Codex login", "Sign in with ChatGPT"],
        );
        expect(await dialog.locator("[data-models-login-api-key]").isVisible()).toBe(true);
        expect(await dialog.locator("select, openclaw-select-picker").count()).toBe(0);
        await dialog
          .locator('a[href="https://docs.openclaw.ai/providers/openai/authentication"]')
          .waitFor();
        expect(await gateway.getRequests("models.authLogin")).toHaveLength(0);
        expect(await gateway.getRequests("models.authSetApiKey")).toHaveLength(0);
        // Opened from the page's catalog, the method step has no footer; the last method stays in view.
        const footerFits = () =>
          dialog.evaluate((element) => {
            const methods = element.querySelector(".model-provider-login__methods")!;
            return methods.getBoundingClientRect().bottom <= element.getBoundingClientRect().bottom;
          });
        expect(await footerFits()).toBe(true);
        await captureProviderProof("login-provider-accounts-and-methods.png", dialog);
        if (recordVisuals) {
          await page.setViewportSize({ width: 390, height: 844 });
          expect(await footerFits()).toBe(true);
          await captureProviderProof("login-provider-accounts-and-methods-narrow.png", dialog);
          await page.setViewportSize({ width: 1280, height: 900 });
        }
        await gateway.deferNext("wizard.next", { answer: { stepId: "instructions" } });
        const popupReady = page.waitForEvent("popup");
        await connectionMethod("Sign in with ChatGPT").click();
        const login = await gateway.waitForRequest("models.authLogin");
        expect(login.params).toEqual({
          sessionId: expect.any(String),
          agentId: "main",
          authChoice: "openai/openai-token-sharing",
        });
        const popup = await popupReady;
        await gateway.waitForRequest("wizard.next", {
          match: { answer: { stepId: "instructions" } },
        });
        await gateway.deferNext("wizard.next");
        await gateway.resolveDeferred("wizard.next");
        await page.getByRole("link", { name: "Reopen browser tab", exact: true }).waitFor();
        await expect.poll(() => popup.url()).toBe(signInUrl);
        expect(await popup.evaluate(() => window.opener)).toBeNull();
        await page.getByRole("button", { name: "Copy sign-in link", exact: true }).waitFor();
        expect(await dialog.textContent()).not.toContain(signInUrl);
        await captureProviderProof("login-browser-waiting.png", dialog);
        await gateway.resolveDeferred("wizard.next");
        await dialog.getByRole("button", { name: "Close", exact: true }).click();
        await expect.poll(() => page.locator("openclaw-modal-dialog").count()).toBe(0);
        await popup.close();
      },
    );
  });
});
