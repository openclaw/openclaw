import { expect, it } from "vitest";
import { reconnectMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import * as setup from "./model-setup-fixtures.test-support.ts";
import { installSetupGateway } from "./model-setup.test-support.ts";

const rpc = setup.setupRpc;
const suite = createControlUiE2eSuite({
  name: "Models discovery credential recovery",
  startServerBeforeBrowser: true,
});

suite.define(() => {
  it("searches the full inline catalog and scans without activating a model", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const detection = setup.makeDetection({
        setupComplete: true,
        candidates: [
          {
            kind: "provider-auto:local-extra",
            modelRef: "local-extra/demo",
            label: "Local Extra",
            detail: "Available locally",
            credentials: true,
          },
        ],
        prepareOptions: [
          { id: "local-extra", label: "Local Extra", actionLabel: "Connect server" },
        ],
      });
      const gateway = await installSetupGateway(page, {
        featureMethods: [rpc.detect, rpc.prepare, rpc.next],
        methodResponses: {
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
      const localTab = page.getByRole("tab", { name: "Local models", exact: true });
      const providersTab = page.getByRole("tab", { name: "Remote providers", exact: true });
      const search = page.getByRole("searchbox", { name: "Search providers…", exact: true });
      const localCard = page.locator('[data-models-catalog-provider="local-extra"]');
      const remoteCard = page.locator('[data-models-catalog-provider="openrouter"]');
      await providersTab.waitFor();
      expect(await providersTab.getAttribute("aria-selected")).toBe("true");
      expect(await localCard.isVisible()).toBe(false);
      const remotePanel = page.getByRole("tabpanel", { name: "Remote providers" });
      await remotePanel.getByRole("heading", { name: "OpenAI", exact: true }).waitFor();
      expect(await remoteCard.isVisible()).toBe(false);
      expect(await search.getAttribute("placeholder")).toBe("Search providers…");
      await expect
        .poll(() => search.evaluate((input) => input === document.activeElement))
        .toBe(true);
      await search.fill("openrouter");
      await remoteCard.waitFor();
      await search.clear();
      await search.fill("local extra");
      await localCard.waitFor();
      expect(await remoteCard.isVisible()).toBe(false);
      await search.clear();
      expect(await localCard.isVisible()).toBe(false);
      await localTab.click();
      await localCard.getByText("Detected", { exact: true }).waitFor();
      expect(await remotePanel.isVisible()).toBe(false);
      const previousScans = (await gateway.getRequests(rpc.detect)).length;
      await page.getByRole("button", { name: "Refresh local models", exact: true }).click();
      await gateway.waitForRequest(rpc.detect, { after: previousScans });
      expect(await localTab.getAttribute("aria-selected")).toBe("true");
      expect(await gateway.getRequests(rpc.prepare)).toHaveLength(0);
      await providersTab.click();
      expect(await localCard.isVisible()).toBe(false);
      await providersTab.press("ArrowRight");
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
