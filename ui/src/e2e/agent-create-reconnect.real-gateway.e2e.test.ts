import path from "node:path";
import type { WebSocketRoute } from "playwright";
import { expect, it } from "vitest";
import type { GatewayFrame } from "../../../packages/gateway-protocol/src/schema/frames.js";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { ControlUiWebSocketFrames } from "../test-helpers/control-ui-websocket-frames.ts";
import { listenChatProvider, startChatGatewayServer } from "./chat-gateway-server.test-support.ts";
import { pairFixture } from "./chat-lifecycle.test-support.ts";
import { callGateway, createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

let instance: OpenClawTestInstance;
const suite = createControlUiE2eSuite({
  name: "Creating an agent while the connection drops",
  startServerBeforeBrowser: true,
  async startServer() {
    const provider = await listenChatProvider((request, response) => {
      request.resume();
      request.once("end", () =>
        writeOpenAiResponsesText(response, {
          text: "Hello, I am new here.",
          messageId: "agent-create-message",
          responseId: "agent-create-response",
        }),
      );
    });
    const server = await startChatGatewayServer(
      () =>
        createChatGatewayInstance({
          name: "agent-create-reconnect",
          provider: "agent-create-fixture",
          identity: "Agent create fixture",
          model: "echo",
          apiKey: "synthetic-unused-key",
          baseUrl: `http://127.0.0.1:${provider.port}/v1`,
          models: [{ id: "echo", name: "Echo" }],
        }),
      provider.cleanup,
    );
    instance = server.instance;
    return server;
  },
});

suite.define(() => {
  it.each(["request", "request, then check", "answer", "answer and check"] as const)(
    "never leaves a new agent unexplained after losing the %s",
    async (lost) => {
      await suite.withPage(
        {
          ...createControlUiE2eContextOptions(),
          serviceWorkers: "allow",
          viewport: { width: 1280, height: 900 },
        },
        async ({ page }) => {
          const name = `Scout ${lost}`;
          const older = `older-${lost.replaceAll(/\W+/gu, "-")}`;
          const requestLost = lost.startsWith("request");
          await callGateway(instance, "agents.create", { agentId: older, name });
          const creates: string[] = [];
          let failing = true;
          let connections = 0;
          let dropCheck = lost === "request, then check";
          let checkDropped = false;
          let connectionsAtCheckDrop = 0;
          let createsAtCheckDrop = 0;
          await page.routeWebSocket(`ws://127.0.0.1:${instance.port}/**`, (socket) => {
            connections++;
            const server = socket.connectToServer();
            const frames = new ControlUiWebSocketFrames();
            let createId: string | undefined;
            const drop = async () => {
              failing = false;
              const loss = { code: 3999, reason: "fixture link loss" };
              await server.close(loss);
              await socket.close(loss);
            };
            const refuse = (route: WebSocketRoute, id: string, message: string) =>
              route.send(
                JSON.stringify({
                  type: "res",
                  id,
                  ok: false,
                  error: { code: "UNAVAILABLE", message },
                }),
              );
            socket.onMessage((message) => {
              frames.sent(message);
              const frame: GatewayFrame = JSON.parse(String(message));
              if (frame.type === "req" && frame.method === "agents.create") {
                creates.push((frame.params as { agentId: string }).agentId);
                if (failing) {
                  createId = frame.id;
                  if (requestLost) {
                    void drop();
                    return;
                  }
                }
              }
              if (
                frame.type === "req" &&
                frame.method === "config.get" &&
                creates.length === 1 &&
                !failing &&
                dropCheck
              ) {
                if (!checkDropped) {
                  checkDropped = true;
                  setTimeout(() => {
                    dropCheck = false;
                    connectionsAtCheckDrop = connections;
                    createsAtCheckDrop = creates.length;
                    void drop();
                  }, 3_000);
                }
                return;
              }
              if (frame.type === "req" && frame.method === "config.get" && createId && failing) {
                refuse(socket, frame.id, "Configuration is not readable.");
                return;
              }
              server.send(message);
            });
            server.onMessage((message) => {
              const observed = frames.received(message);
              if (!createId || observed?.responseId !== createId) {
                socket.send(message);
              } else if (lost === "answer" && failing) {
                void drop();
              } else if (lost === "answer and check" && observed.complete) {
                refuse(socket, createId, "The answer was lost.");
              }
            });
          });
          await pairFixture(page, instance);
          await page.goto(new URL("chat/main", suite.server.baseUrl).href);
          await waitForControlUiGatewayReady(page);
          await page.locator("openclaw-app-sidebar .sidebar-agent-card__main").click();
          await page.locator('.sidebar-agent-menu [data-value="command:new-agent"]').click();
          const dialog = page.locator(".agent-create-dialog");
          await dialog.locator('input[name="name"]').fill(name);
          await dialog.locator('button[type="submit"]').click();
          await expect.poll(() => creates.length, { timeout: 60_000 }).toBeGreaterThan(0);
          if (lost === "answer and check") {
            await page
              .getByText(/The answer was lost|confirmed/u)
              .filter({ visible: true })
              .first()
              .waitFor({ timeout: 60_000 });
            await page.screenshot({
              path: path.join(suite.artifactDir, "check-failed.png"),
              animations: "disabled",
            });
            expect(await dialog.getByRole("alert").textContent()).toContain("The answer was lost.");
            const alertBox = await dialog.getByRole("alert").boundingBox();
            const actionsBox = await dialog.locator(".agent-create-dialog__actions").boundingBox();
            expect(alertBox!.y + alertBox!.height).toBeLessThanOrEqual(actionsBox!.y);
            expect(await dialog.locator('input[name="name"]').inputValue()).toBe(name);
            await dialog.locator('button[type="submit"]').click();
            await dialog
              .getByRole("alert")
              .getByText("Configuration is not readable.")
              .waitFor({ timeout: 60_000 });
            expect(creates).toHaveLength(1);
            expect(await dialog.locator('input[name="name"]').inputValue()).toBe(name);
            failing = false;
            await dialog.locator('button[type="submit"]').click();
          } else {
            await expect
              .poll(() => connections, { timeout: 60_000 })
              .toBeGreaterThan(lost === "request, then check" ? 2 : 1);
            await waitForControlUiGatewayReady(page);
          }
          const opened = expect
            .poll(() => new URL(page.url()).pathname, { timeout: 30_000 })
            .toBe(`/chat/${creates[0]}`);
          await opened.catch(async (error: unknown) => {
            await page.screenshot({
              path: path.join(suite.artifactDir, `lost-${lost}.png`),
              animations: "disabled",
            });
            throw error;
          });
          await page
            .locator('openclaw-chat-pane[aria-hidden="false"]')
            .getByText(`Hi, I’m ${name}. Happy to help.`)
            .waitFor({ timeout: 60_000 });
          await page.screenshot({
            path: path.join(suite.artifactDir, `lost-${lost}.png`),
            animations: "disabled",
          });
          const { agents } = JSON.parse(await callGateway(instance, "agents.list", {})) as {
            agents: { id: string; name?: string }[];
          };
          const named = agents.filter((agent) => agent.name === name).map((agent) => agent.id);
          expect(new Set(named)).toEqual(new Set([older, creates[0]]));
          expect(named).toHaveLength(2);
          expect(creates).toHaveLength(requestLost ? 2 : 1);
          if (lost === "request, then check") {
            expect(createsAtCheckDrop).toBe(1);
            expect(connections).toBeGreaterThan(connectionsAtCheckDrop);
          }
          expect(new Set(creates).size).toBe(1);
          expect(
            await page
              .getByText(/confirmed|Couldn’t/u)
              .filter({ visible: true })
              .count(),
          ).toBe(0);
        },
      );
    },
  );
});
