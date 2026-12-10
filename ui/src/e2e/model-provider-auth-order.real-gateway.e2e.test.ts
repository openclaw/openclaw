import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import type { OpenClawConfig } from "../../../src/config/types.openclaw.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.js";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.js";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.js";
import { expandProvider } from "./model-providers.test-support.ts";

const planProfileId = "google:1076915035";
const keyProfileId = "google:manual";
let instance: OpenClawTestInstance;
let artifactDir: string;

const suite = createControlUiE2eSuite({
  name: "Provider-wide auth.order through a real Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    artifactDir = createControlUiE2eArtifactDir("model-provider-auth-order");
    instance = await createOpenClawTestInstance({
      name: "model-provider-auth-order",
      reserveIdlePort: false,
      env: {
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_SKIP_PROVIDERS: undefined,
        VITEST: undefined,
        NODE_ENV: undefined,
      },
    });
    const base: OpenClawConfig = JSON.parse(await fs.readFile(instance.configPath, "utf8"));
    await instance.state.writeConfig({
      ...base,
      gateway: { ...base.gateway, controlUi: { enabled: true } },
      agents: { ownership: "explicit", entries: { main: {} } },
      models: { catalogRefresh: { enabled: false } },
      cron: { enabled: false },
      plugins: { slots: { memory: "none" } },
      // A key-first order written before key saves stopped writing one.
      auth: { order: { google: [keyProfileId, planProfileId] } },
    });
    await instance.state.writeAuthProfiles({
      version: 1,
      profiles: {
        [planProfileId]: {
          type: "oauth",
          provider: "google",
          access: "synthetic-access",
          refresh: "synthetic-refresh",
          expires: Date.now() + 86_400_000,
          email: "user@example.com",
          accountId: "1076915035",
          subscriptionType: "google-ai-ultra",
        },
        [keyProfileId]: { type: "api_key", provider: "google", key: "synthetic-key" },
      },
    });
    const close = async () => {
      try {
        await fs.writeFile(path.join(artifactDir, "gateway.log"), instance.logs());
      } finally {
        await instance.cleanup();
      }
    };
    try {
      await instance.startGateway();
      return { baseUrl: `http://127.0.0.1:${instance.port}/`, close };
    } catch (error) {
      await close();
      throw error;
    }
  },
});

suite.define(() => {
  it("removes the provider-wide auth.order and shows automatic priority", async () => {
    await suite.withPage(
      {
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { width: 1280, height: 900 },
        colorScheme: "light",
      },
      async ({ page }) => {
        const handoff = await instance.cli(["dashboard", "--json"]);
        expect(handoff.code, handoff.stderr).toBe(0);
        const { browserUrl }: { browserUrl: string } = JSON.parse(handoff.stdout);
        const url = new URL("settings/model-providers", browserUrl);
        url.hash = new URL(browserUrl).hash;
        await page.goto(url.href);
        await waitForControlUiGatewayReady(page);
        const card = await expandProvider(page, "google");
        const managed = card.getByText("Priority is managed by auth.order.");
        await managed.waitFor();
        await card.screenshot({ path: path.join(artifactDir, "auth-order-before.png") });
        const clear = card.getByRole("button", { name: "Clear auth.order for all agents" });
        await expect.poll(() => clear.isEnabled()).toBe(true);

        await clear.click();
        await expect.poll(() => managed.count(), { timeout: 20_000 }).toBe(0);
        expect(await clear.count()).toBe(0);
        expect(await card.getByRole("button", { name: "Clear custom order" }).count()).toBe(0);
        await card.screenshot({ path: path.join(artifactDir, "auth-order-after.png") });

        const saved: OpenClawConfig = JSON.parse(await fs.readFile(instance.configPath, "utf8"));
        await fs.writeFile(
          path.join(artifactDir, "config-after.json"),
          JSON.stringify(saved.auth ?? null, null, 2),
        );
        expect(saved.auth?.order).toBeUndefined();
      },
    );
  });
});
