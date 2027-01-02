import path from "node:path";
import { expect, it } from "vitest";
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
let instance: OpenClawTestInstance | undefined;
const reachableSsh = `data:text/javascript,${encodeURIComponent(`
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) =>
  String(command).endsWith("/ssh") && Array.isArray(args) && !args.includes("-G")
    ? spawn(process.execPath, ["-e", ""], options)
    : spawn(command, args, options);
syncBuiltinESMExports();
`)}`;
const suite = createControlUiE2eSuite({
  name: "Shared settings save with a real built Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    const owner = await createOpenClawTestInstance({
      name: "config-patch-reconnect",
      entrypoint: ["dist/index.js"],
      env: {
        NODE_OPTIONS: `--import ${reachableSsh}`,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        VITEST: undefined,
      },
      config: {
        gateway: {
          controlUi: { enabled: true, root: path.resolve("dist/control-ui") },
          nodes: { ssh: { Lab: { host: "127.0.0.1", user: "before", port: 9 } } },
        },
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
  it.each(["nothing", "request", "answer"])(
    "settles an SSH machine edit when the %s is lost",
    async (lost) => {
      const owner = instance;
      if (!owner) {
        throw new Error("Gateway fixture was not started");
      }
      const user = `after-${lost}`;
      const handoff = await owner.cli(["dashboard", "--json"]);
      const browserUrl = String(record(JSON.parse(handoff.stdout)).browserUrl);
      const url = new URL("settings/devices", browserUrl);
      url.hash = new URL(browserUrl).hash;
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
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
            if (frame.type === "req" && frame.method === "config.patch") {
              sends++;
              actionId = frame.id;
              if (lost === "request" && connectionsAtDrop === undefined) {
                void drop();
                return;
              }
            }
            server.send(message);
          });
          server.onMessage((message) => {
            const observed = frames.received(message);
            if (actionId !== undefined && observed?.responseId === actionId && observed.complete) {
              if (lost === "answer" && connectionsAtDrop === undefined) {
                void drop();
                return;
              }
            }
            socket.send(message);
          });
        });
        expect((await page.goto(url.href))?.status()).toBe(200);
        await waitForControlUiGatewayReady(page);
        const dialog = page.getByRole("dialog");
        const failure = dialog.getByText("Couldn’t save the SSH settings.", { exact: false });
        const save = dialog.getByRole("button", { name: "Save", exact: true });
        const entry = page.getByText("Lab", { exact: true }).first();
        await entry.waitFor({ timeout: 30_000 });
        const edit = page.getByRole("button", { name: "Edit", exact: true }).first();
        if (!(await edit.isVisible())) {
          await entry.click();
        }
        await edit.click();
        await dialog.locator('input[name="user"]').fill(user);
        await save.click();
        if (lost !== "nothing") {
          await expect.poll(() => connectionsAtDrop, { timeout: 60_000 }).toBeDefined();
          await expect
            .poll(() => connections, { timeout: 60_000 })
            .toBeGreaterThan(connectionsAtDrop!);
          await waitForControlUiGatewayReady(page);
        }
        if (lost === "request") {
          await failure.waitFor({ timeout: 30_000 });
          await save.click();
        }
        await expect
          .poll(async () => (await dialog.count()) === 0 || (await failure.count()) > 0, {
            timeout: 30_000,
          })
          .toBe(true);
        await page.screenshot({
          path: path.join(suite.artifactDir, `ssh-${lost}-settled.png`),
          animations: "disabled",
        });
        expect(await dialog.count()).toBe(0);
        expect(sends).toBe(lost === "request" ? 2 : 1);
        const stored = await owner.cli(["config", "get", "gateway.nodes.ssh.Lab.user", "--json"]);
        expect(JSON.parse(stored.stdout)).toBe(user);
      });
    },
  );
});
