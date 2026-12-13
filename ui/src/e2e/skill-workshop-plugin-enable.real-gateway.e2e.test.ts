import { readFile } from "node:fs/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import type { GatewayClient } from "../../../src/gateway/client.ts";
import { acquireGatewayTestClient } from "../../../test/helpers/gateway-client.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { recordControlUiE2eFailureFacts } from "../test-helpers/control-ui-e2e-diagnostics.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { enterControlUiSession } from "../test-helpers/control-ui-session-entry.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { disableWorkshopWhenIdle } from "./skill-workshop-plugin-enable.test-support.ts";

const PLUGIN_ID = "skill-workshop";

// One disabled plugin behind a restrictive allowlist proves both settings are updated.
let instance: OpenClawTestInstance;
let admin: GatewayClient;
const suite = createControlUiE2eSuite({
  name: "Skill Workshop turned on from its page past a plugin allowlist",
  startServerBeforeBrowser: true,
  async startServer() {
    const owner = await createOpenClawTestInstance({
      name: "skill-workshop-off",
      // Plugin lifecycle (enable, publish, method catalog refresh) needs the full Gateway.
      env: { OPENCLAW_TEST_MINIMAL_GATEWAY: "0" },
      config: {
        gateway: { controlUi: { enabled: true } },
        agents: {
          defaults: { model: { primary: "fixture/catalog-only" } },
          entries: { main: {} },
        },
        models: { catalogRefresh: { enabled: false } },
        plugins: {
          allow: ["memory-core"],
          entries: { [PLUGIN_ID]: { enabled: false } },
        },
        meta: { migrations: { skillWorkshopPlugin: true } },
      },
    });
    instance = owner;
    const close = () =>
      runQaGatewayFixture(
        () => admin?.stopAndWait(),
        () => owner.cleanup(),
      );
    try {
      await owner.startGateway();
      admin = await acquireGatewayTestClient(
        {
          url: owner.url,
          token: owner.gatewayToken,
          env: owner.env,
          clientName: "cli",
          mode: "cli",
          scopes: ["operator.admin", "operator.read"],
          deviceIdentity: null,
          deviceAuthScope: owner.url,
          requestTimeoutMs: 20_000,
        },
        {
          timeoutMs: 10_000,
          timeoutMessage: "Skill Workshop admin client did not connect",
          closeMessage: "Skill Workshop admin client closed during connect",
        },
      );
      return { baseUrl: `http://127.0.0.1:${owner.port}/`, close };
    } catch (error) {
      return await runQaGatewayFixture(async (): Promise<never> => {
        throw error;
      }, close);
    }
  },
});

async function pluginEnabled(): Promise<boolean | undefined> {
  const { plugins } = await admin.request<{ plugins: Array<{ id: string; enabled: boolean }> }>(
    "plugins.list",
    {},
  );
  return plugins.find((plugin) => plugin.id === PLUGIN_ID)?.enabled;
}

async function openWorkshop(page: Page) {
  await evaluateControlUiContext(page, (context) => context.navigate("skill-workshop"));
  await page.locator("openclaw-skill-workshop-page").waitFor();
}

suite.define(() => {
  it("turns the plugin on from the Workshop page and loads it without a reload", async () => {
    const dashboard = await instance.cli(["dashboard", "--json"]);
    expect(dashboard.code, dashboard.stderr).toBe(0);
    const fragment = new URL(JSON.parse(dashboard.stdout).browserUrl).hash;
    expect(await pluginEnabled()).toBe(false);

    await suite.withPage(
      {
        viewport: { width: 1280, height: 900 },
        locale: "en-US",
        serviceWorkers: "block",
        permissions: ["local-network-access"],
      },
      async ({ page }) => {
        const sent: Array<{ id: string; method?: string }> = [];
        const responses = new Set<string>();
        const refused = new Set<string>();
        const enableWrites = () =>
          sent.filter((frame) => frame.method === "plugins.setEnabled" && !refused.has(frame.id));
        const observedMethods = new Set([
          "plugins.setEnabled",
          "plugins.uiDescriptors",
          "skills.workshop.list",
          "skills.workshop.changes",
        ]);
        page.on("websocket", (socket) => {
          socket.on("framesent", ({ payload }) => {
            const frame = JSON.parse(payload.toString()) as { id: string; method?: string };
            sent.push(frame);
            if (frame.method && observedMethods.has(frame.method)) {
              recordControlUiE2eFailureFacts(page, { [frame.method]: "sent" });
            }
          });
          socket.on("framereceived", ({ payload }) => {
            const frame = JSON.parse(payload.toString()) as {
              type: string;
              id: string;
              ok?: boolean;
              event?: string;
              payload?: unknown;
              error?: {
                code?: string;
                retryable?: boolean;
                details?: { mutationAccepted?: boolean };
              };
            };
            if (frame.type === "event" && frame.event === "plugins.changed") {
              recordControlUiE2eFailureFacts(page, { workshopRegistryChanged: true });
            }
            const method = sent.find(({ id }) => id === frame.id)?.method;
            if (frame.type === "res" && method && observedMethods.has(method)) {
              recordControlUiE2eFailureFacts(page, { [method]: frame.ok ? "ok" : "error" });
              if (method === "plugins.uiDescriptors" && frame.ok && isRecord(frame.payload)) {
                recordControlUiE2eFailureFacts(page, {
                  workshopMethodAdvertised:
                    Array.isArray(frame.payload.methods) &&
                    frame.payload.methods.includes("skills.workshop.list"),
                });
              }
            }
            if (
              frame.type === "res" &&
              method === "plugins.setEnabled" &&
              frame.ok === false &&
              frame.error?.code === "UNAVAILABLE" &&
              frame.error.retryable === true &&
              frame.error.details?.mutationAccepted === false
            ) {
              refused.add(frame.id);
            }
            if (frame.type === "res" && frame.ok) {
              responses.add(frame.id);
            }
          });
        });
        const workshopRequests = () =>
          sent.filter((frame) => frame.method?.startsWith("skills.workshop."));
        const url = new URL(controlUiSessionUrl(suite.server.baseUrl, "agent:main:main", "chat"));
        url.hash = fragment;
        await page.goto(url.toString());
        await enterControlUiSession(page);
        await waitForControlUiGatewayReady(page);
        await openWorkshop(page);

        // Off: the page explains it, offers the switch, and never calls missing methods.
        const enable = page.getByRole("button", { name: "Turn on Skill Workshop" });
        await enable.waitFor();
        await expect.poll(() => page.getByText("Skill Workshop is off").count()).toBe(1);
        expect(workshopRequests()).toEqual([]);

        await enable.click();
        // The Gateway publishes the plugin and the open page loads it in place.
        await page.getByText("No learned skills yet").waitFor({ timeout: 60_000 });
        // Focus moves from the departed button to the panel, not the page body.
        await expect
          .poll(() =>
            page.evaluate(() =>
              document.activeElement?.textContent?.includes("No learned skills yet"),
            ),
          )
          .toBe(true);
        expect(workshopRequests().map((frame) => frame.method)).toContain("skills.workshop.list");
        expect(await pluginEnabled()).toBe(true);
        // The Gateway persisted the switch (and any allowlist entry) to the authored config.
        const config = JSON.parse(await readFile(instance.state.configPath, "utf8"));
        expect(config.plugins?.allow).toEqual(["memory-core", PLUGIN_ID]);
        expect(config.plugins?.entries?.[PLUGIN_ID]?.enabled).toBe(true);
        await expect(
          admin.request("skills.workshop.list", { agentId: "main" }),
        ).resolves.toMatchObject({ agentId: "main", skills: [] });

        // Publication precedes lifecycle cleanup; join the mutation before the next write.
        await expect
          .poll(() => enableWrites().map((frame) => responses.has(frame.id)), { timeout: 60_000 })
          .toEqual([true]);

        // The choice is durable: a fresh load serves the Workshop directly.
        await page.reload();
        await waitForControlUiGatewayReady(page);
        await openWorkshop(page);
        await page.getByText("No learned skills yet").waitFor({ timeout: 30_000 });
        expect(await page.getByRole("button", { name: "Turn on Skill Workshop" }).count()).toBe(0);

        // Turned off elsewhere, the open page switches back to the off state.
        await disableWorkshopWhenIdle(admin);
        await page
          .getByRole("button", { name: "Turn on Skill Workshop" })
          .waitFor({ timeout: 60_000 });
        expect(await pluginEnabled()).toBe(false);
      },
    );
  });
});
