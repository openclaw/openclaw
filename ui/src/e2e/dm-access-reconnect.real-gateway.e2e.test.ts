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
import { createRequireRecord } from "../../../test/helpers/record.js";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { ControlUiWebSocketFrames } from "../test-helpers/control-ui-websocket-frames.ts";
import { startChatGatewayServer } from "./chat-gateway-server.test-support.ts";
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
    const server = await startChatGatewayServer(
      () =>
        createOpenClawTestInstance({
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
        }),
      [],
    );
    instance = server.instance;
    return server;
  },
});

suite.define(() => {
  it.each([
    { action: "Approve", lost: "request", sender: "100001" },
    { action: "Approve", lost: "answer", sender: "100002" },
    { action: "Dismiss", lost: "request", sender: "100003" },
    { action: "Dismiss", lost: "answer", sender: "100004" },
    { action: "Approve", lost: "answer", sender: "100005", slowList: true },
  ])(
    "settles $action when the connection drops with the $lost (slow list: $slowList)",
    async ({ action, lost, sender, slowList }) => {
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
        let releaseList: (() => void) | undefined;
        await page.routeWebSocket(`ws://127.0.0.1:${owner.port}/**`, (socket) => {
          connections++;
          const server = socket.connectToServer();
          const frames = new ControlUiWebSocketFrames();
          let actionId: unknown;
          let listId: unknown;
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
            if (
              slowList &&
              connectionsAtDrop !== undefined &&
              frame.method === "channels.pairing.list"
            ) {
              listId ??= frame.id;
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
            if (listId !== undefined && observed?.responseId === listId) {
              releaseList = () => socket.send(message);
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
            path: path.join(
              suite.artifactDir,
              `dm-${action}-${lost}${slowList ? "-slow" : ""}-${step}.png`,
            ),
            animations: "disabled",
          });
        const waiting = async () =>
          (await listChannelPairingRequests(channel, owner.env)).some(
            (request) => request.id === sender,
          );
        await row.waitFor({ timeout: 60_000 });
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
        if (lost === "request") {
          await toasts.filter({ hasText: "Couldn’t confirm" }).waitFor();
          expect(await waiting()).toBe(true);
          expect(await row.isVisible()).toBe(true);
          await shot("unconfirmed");
          await confirm.click();
        }
        if (slowList) {
          await expect.poll(() => releaseList, { timeout: 30_000 }).toBeDefined();
          const actions = dialog.locator("openclaw-modal-actions").getByRole("button");
          await shot("checking");
          expect(await actions.last().isDisabled()).toBe(true);
          expect(await actions.first().isEnabled()).toBe(true);
          releaseList!();
        }
        await dialog.waitFor({ state: "hidden" });
        await row.waitFor({ state: "hidden" });
        await page
          .locator("#channels-pairing-requests")
          .getByText("No DM access requests")
          .waitFor();
        expect(await waiting()).toBe(false);
        await shot("settled");
        expect(sends).toBe(lost === "request" ? 2 : 1);
        expect(await toasts.count()).toBe(lost === "request" ? 1 : 0);
        expect(
          (await readChannelAllowFromStore(channel, owner.env, accountId)).includes(sender),
        ).toBe(action === "Approve");
      });
    },
  );
});
