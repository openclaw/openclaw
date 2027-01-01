import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import type { GatewayFrame } from "../../../packages/gateway-protocol/src/schema/frames.js";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { ControlUiWebSocketFrames } from "../test-helpers/control-ui-websocket-frames.ts";
import { listenChatProvider, startChatGatewayServer } from "./chat-gateway-server.test-support.ts";
import { pairFixture } from "./chat-lifecycle.test-support.ts";
import { createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const WORKER = "slow-worker-fixture";

async function writeWorkerPlugin(root: string) {
  const pluginDir = path.join(root, WORKER);
  await mkdir(pluginDir, { recursive: true });
  const writeJson = (name: string, value: unknown) =>
    writeFile(path.join(pluginDir, name), JSON.stringify(value));
  await writeJson("package.json", {
    name: WORKER,
    type: "module",
    openclaw: { extensions: ["./index.js"] },
  });
  await writeJson("openclaw.plugin.json", {
    id: WORKER,
    activation: { onStartup: true },
    contracts: { workerProviders: [WORKER] },
    configSchema: { type: "object", additionalProperties: false, properties: {} },
  });
  await writeFile(
    path.join(pluginDir, "index.js"),
    `export default {
      id: "${WORKER}",
      register(api) {
        api.registerWorkerProvider({
          id: "${WORKER}",
          supportedExecutionModes: ["worker-turn", "remote-exec"],
          resolveAllocation: async () => ({ status: "absent" }),
          provision: () => new Promise((_, reject) => setTimeout(() => reject(new Error("fixture worker never starts")), 300_000).unref()),
          inspect: async () => ({ status: "active", sharedHost: false }),
          destroy: async () => {},
        });
      },
    };`,
  );
  return pluginDir;
}

let instance: OpenClawTestInstance;
const suite = createControlUiE2eSuite({
  name: "Starting a worker chat while the connection drops",
  startServerBeforeBrowser: true,
  async startServer() {
    const provider = await listenChatProvider((request, response) => {
      request.resume();
      request.once("end", () =>
        writeOpenAiResponsesText(response, {
          text: "Done.",
          messageId: "worker-reconnect-message",
          responseId: "worker-reconnect-response",
        }),
      );
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "worker-reconnect-"));
    const pluginDir = await writeWorkerPlugin(root);
    const server = await startChatGatewayServer(
      () =>
        createChatGatewayInstance({
          name: "worker-reconnect",
          provider: "worker-reconnect-fixture",
          identity: "Worker reconnect fixture",
          model: "echo",
          apiKey: "synthetic-unused-key",
          baseUrl: `http://127.0.0.1:${provider.port}/v1`,
          models: [{ id: "echo", name: "Echo" }],
          config: {
            cloudWorkers: { profiles: { [WORKER]: { provider: WORKER, settings: {} } } },
            plugins: {
              allow: [WORKER],
              load: { paths: [pluginDir] },
              entries: { [WORKER]: { enabled: true } },
            },
          },
        }),
      [...provider.cleanup, () => rm(root, { recursive: true, force: true })],
    );
    instance = server.instance;
    return server;
  },
});

suite.define(() => {
  it.each(["request", "answer"] as const)(
    "sends the first message after losing the %s that starts its worker",
    async (lost) => {
      await suite.withPage(
        {
          ...createControlUiE2eContextOptions(),
          serviceWorkers: "allow",
          viewport: { width: 1280, height: 900 },
        },
        async ({ page }) => {
          const dispatches: unknown[] = [];
          const sends: string[] = [];
          const accepted: boolean[] = [];
          const replies: string[] = [];
          let failing = true;
          let connections = 0;
          await page.routeWebSocket(`ws://127.0.0.1:${instance.port}/**`, (socket) => {
            connections++;
            const server = socket.connectToServer();
            const frames = new ControlUiWebSocketFrames();
            let dispatchId: string | undefined;
            const watched = new Map<string, string>();
            const drop = async () => {
              failing = false;
              const loss = { code: 3999, reason: "fixture link loss" };
              await server.close(loss);
              await socket.close(loss);
            };
            socket.onMessage((message) => {
              frames.sent(message);
              const frame: GatewayFrame = JSON.parse(String(message));
              if (frame.type === "req") {
                if (frame.method === "sessions.dispatch") {
                  dispatches.push(frame.params);
                  watched.set(frame.id, frame.method);
                  if (failing) {
                    dispatchId = frame.id;
                    if (lost === "request") {
                      void drop();
                      return;
                    }
                  }
                } else if (frame.method === "chat.send") {
                  sends.push((frame.params as { message: string }).message);
                  watched.set(frame.id, frame.method);
                } else if (frame.method === "sessions.describe" && !failing) {
                  watched.set(frame.id, frame.method);
                }
              }
              server.send(message);
            });
            server.onMessage((message) => {
              const observed = frames.received(message);
              const method = observed?.responseId && watched.get(observed.responseId);
              if (method === "chat.send") {
                accepted.push((JSON.parse(String(message)) as { ok: boolean }).ok);
              }
              if (method) {
                replies.push(`${method} ${String(message).slice(0, 400)}`);
              }
              if (failing && dispatchId && observed?.responseId === dispatchId) {
                void drop();
                return;
              }
              socket.send(message);
            });
          });
          await pairFixture(page, instance);
          await page.goto(new URL("new", suite.server.baseUrl).href);
          await waitForControlUiGatewayReady(page);
          await page.locator("#new-session-where-trigger").click();
          const where = page.locator(".oc-popover.new-session-page__where-popover");
          await where.waitFor();
          await page.screenshot({ path: path.join(suite.artifactDir, `where-${lost}.png`) });
          await where.getByRole("button", { name: WORKER }).first().click();
          const message = `Work on the lost ${lost}.`;
          await page.locator(".new-session-page__message").fill(message);
          await page.getByRole("button", { name: "Start session" }).click();
          const shot = (name: string) =>
            page.screenshot({
              path: path.join(suite.artifactDir, `worker-${lost}-${name}.png`),
              animations: "disabled",
            });
          try {
            await expect.poll(() => dispatches.length, { timeout: 30_000 }).toBeGreaterThan(0);
            await expect.poll(() => connections, { timeout: 60_000 }).toBeGreaterThan(1);
            await expect.poll(() => accepted, { timeout: 30_000 }).toEqual([true]);
            expect(sends).toEqual([message]);
          } finally {
            await shot("end");
            console.log(
              `F18 ${lost}`,
              JSON.stringify({ dispatches, sends, connections, replies: replies.slice(0, 8) }),
              JSON.stringify(await page.getByRole("alert").allTextContents()),
            );
          }
          expect(await page.getByRole("alert").filter({ visible: true }).allTextContents()).toEqual(
            [],
          );
          expect(dispatches).toHaveLength(lost === "request" ? 2 : 1);
        },
      );
    },
  );
});
