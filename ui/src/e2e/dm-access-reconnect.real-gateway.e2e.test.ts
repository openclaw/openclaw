import path from "node:path";
import { expect, it } from "vitest";
import {
  listChannelPairingRequests,
  readChannelAllowFromStore,
  upsertChannelPairingRequest,
} from "../../../src/pairing/pairing-store.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { createRequireRecord } from "../../../test/helpers/record.js";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { ControlUiWebSocketFrames } from "../test-helpers/control-ui-websocket-frames.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const record = createRequireRecord("record", "expected-object-value");
const channel = "telegram";
const accountId = "default";
let instance: OpenClawTestInstance | undefined;
const suite = createControlUiE2eSuite({
  name: "DM access with a real built Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    const owner = await createOpenClawTestInstance({
      name: "dm-access-reconnect",
      entrypoint: ["dist/index.js"],
      env: {
        OPENCLAW_BUNDLED_PLUGINS_DIR: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
        OPENCLAW_SKIP_CHANNELS: undefined,
        OPENCLAW_SKIP_PROVIDERS: undefined,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        VITEST: undefined,
      },
      config: {
        gateway: { controlUi: { enabled: true, root: path.resolve("dist/control-ui") } },
        channels: {
          telegram: {
            enabled: true,
            botToken: "123456:synthetic-token",
            apiRoot: "http://127.0.0.1:9",
            dmPolicy: "pairing",
          },
        },
        plugins: { entries: { telegram: { enabled: true } } },
        cron: { enabled: false },
        update: { checkOnStart: false },
      },
    });
    instance = owner;
    try {
      await owner.startGateway();
      return { baseUrl: `http://127.0.0.1:${owner.port}/`, close: () => owner.cleanup() };
    } catch (error) {
      return await runQaGatewayFixture(
        async (): Promise<never> => {
          throw error;
        },
        () => owner.cleanup(),
      );
    }
  },
});

suite.define(() => {
  it.each([
    { action: "Approve", lost: "request", sender: "100001" },
    { action: "Approve", lost: "answer", sender: "100002" },
    { action: "Dismiss", lost: "request", sender: "100003" },
    { action: "Dismiss", lost: "answer", sender: "100004" },
  ])(
    "settles $action when the connection drops with the $lost",
    async ({ action, lost, sender }) => {
      const owner = instance;
      if (!owner) {
        throw new Error("Gateway fixture was not started");
      }
      await upsertChannelPairingRequest({ channel, accountId, id: sender, env: owner.env });
      const handoff = await owner.cli(["dashboard", "--json"]);
      const browserUrl = String(record(JSON.parse(handoff.stdout)).browserUrl);
      const url = new URL("settings/channels", browserUrl);
      url.hash = new URL(browserUrl).hash;
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const method = `channels.pairing.${action.toLowerCase()}`;
        let sends = 0;
        let connections = 0;
        let connectionsAtDrop: number | undefined;
        await page.routeWebSocket(`ws://127.0.0.1:${owner.port}/**`, (socket) => {
          connections++;
          const server = socket.connectToServer();
          const frames = new ControlUiWebSocketFrames();
          let actionId: unknown;
          const drop = async () => {
            connectionsAtDrop = connections;
            const loss = { code: 3999, reason: "fixture link loss" };
            await server.close(loss);
            await socket.close(loss);
          };
          socket.onMessage((message) => {
            frames.sent(message);
            const frame = record(JSON.parse(message.toString()));
            if (frame.type === "req" && frame.method === method) {
              sends++;
              if (connectionsAtDrop === undefined) {
                actionId = frame.id;
                if (lost === "request") {
                  void drop();
                  return;
                }
              }
            }
            server.send(message);
          });
          server.onMessage((message) => {
            const observed = frames.received(message);
            if (actionId !== undefined && observed?.responseId === actionId) {
              if (connectionsAtDrop === undefined) {
                void drop();
              }
              return;
            }
            socket.send(message);
          });
        });
        expect((await page.goto(url.href))?.status()).toBe(200);
        await waitForControlUiGatewayReady(page);
        const row = page
          .locator("#channels-pairing-requests .channels-pairing-request")
          .filter({ hasText: sender });
        const dialog = page.getByRole("dialog");
        const toasts = page.locator("openclaw-toast-host .app-toast");
        const shot = (step: string) =>
          page.screenshot({
            path: path.join(suite.artifactDir, `dm-${action}-${lost}-${step}.png`),
            animations: "disabled",
          });
        const look = async (step: string) => {
          const requests = await listChannelPairingRequests(channel, owner.env);
          const allowed = await readChannelAllowFromStore(channel, owner.env, accountId);
          await shot(step);
          console.log(
            "DM",
            JSON.stringify({
              action,
              lost,
              step,
              sends,
              waiting: requests.some((request) => request.id === sender),
              allowed: allowed.includes(sender),
              rows: await row.count(),
              dialog: (await dialog.count()) ? await dialog.first().innerText() : null,
              toasts: await toasts.allInnerTexts(),
              notice: await page.locator(".channels-pairing-feedback").allInnerTexts(),
            }),
          );
        };
        const plugin = await owner.cli(["plugins", "inspect", channel, "--json"]);
        console.log(
          "DM plugin",
          plugin.code,
          plugin.stdout.replaceAll(/\s+/g, " ").slice(0, 700),
          plugin.stderr.slice(0, 300),
        );
        const listed = await owner.cli(["gateway", "call", "channels.pairing.list", "--json"]);
        console.log(
          "DM listed",
          listed.code,
          listed.stdout.replaceAll(/\s+/g, " ").slice(0, 700),
          listed.stderr.slice(0, 300),
        );
        try {
          await row.waitFor({ timeout: 20_000 });
        } catch (error) {
          await shot("missing");
          throw error;
        }
        await row.getByRole("button", { name: new RegExp(`^${action}`) }).click();
        const confirm = dialog
          .locator("openclaw-modal-actions")
          .getByRole("button", { name: action, exact: true });
        await confirm.click();
        await expect.poll(() => connectionsAtDrop, { timeout: 30_000 }).toBeDefined();
        await expect
          .poll(() => connections, { timeout: 60_000 })
          .toBeGreaterThan(connectionsAtDrop!);
        await waitForControlUiGatewayReady(page);
        await page.waitForTimeout(3_000);
        await look("reconnected");
        if (await confirm.count()) {
          await confirm.click({ timeout: 5_000 });
          await page.waitForTimeout(3_000);
          await look("again");
        }
        expect(await row.count()).toBe(0);
        expect(await dialog.count()).toBe(0);
        expect(sends).toBe(1);
      });
    },
  );
});
